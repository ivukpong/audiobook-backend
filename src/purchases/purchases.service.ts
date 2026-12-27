import { Injectable, Logger, BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma, PurchaseStatus } from '@prisma/client';
import { PrismaService } from '../common/prisma.service';
import { PaystackService, PaystackTransaction } from '../paystack/paystack.service';
import { BooksService } from '../books/books.service';
import { StorageService } from '../storage/storage.service';
import { InitPurchaseDto } from './dto/init-purchase.dto';
import { ListPurchasesDto, UpdatePurchaseDto } from './dto/admin-purchases.dto';

const IN_PROGRESS_STATUSES = ['ongoing', 'pending', 'processing', 'queued'];
const RECHECK_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
const ADMIN_PAGE_SIZE = 25;
const ADMIN_INCLUDE = {
  user: { select: { id: true, name: true, email: true } },
  book: { select: { id: true, title: true } },
} satisfies Prisma.PurchaseInclude;

type SettleResult = {
  purchase: Prisma.PurchaseGetPayload<{
    include: { book: { select: { id: true; title: true } } };
  }> | null;
  /** True only when this call unlocked the purchase. */
  completed: boolean;
  review?: string;
};

@Injectable()
export class PurchasesService {
  private readonly logger = new Logger(PurchasesService.name);

  constructor(
    private prisma: PrismaService,
    private paystack: PaystackService,
    private books: BooksService,
    private storage: StorageService,
  ) {}

  async initiate(userId: string, userEmail: string, dto: InitPurchaseDto) {
    const book = await this.books.findOne(dto.bookId);
    const existing = await this.prisma.purchase.findUnique({
      where: { userId_bookId: { userId, bookId: dto.bookId } },
    });
    if (existing?.status === 'COMPLETED') throw new BadRequestException('You already own this book');

    // The new checkout replaces the stored reference, so first make sure the
    // previous one wasn't paid. Otherwise the buyer could be charged twice.
    if (existing?.status === 'PENDING' && (await this.recheckPending(existing.paystackRef))) {
      throw new BadRequestException('You have already paid for this book. It is now in your library.');
    }

    const amountKobo = Math.round(book.price * 100);
    const tx = await this.paystack.initializeTransaction(
      userEmail, amountKobo, dto.bookId, userId, dto.callbackUrl,
    );
    await this.saveCheckout(userId, dto.bookId, {
      paystackRef: tx.reference,
      amountPaid: book.price,
      currency: book.currency,
    });

    return { authorizationUrl: tx.authorization_url, reference: tx.reference };
  }

  /** Never moves a COMPLETED purchase back to PENDING, even if payment lands mid-request. */
  private async saveCheckout(
    userId: string,
    bookId: string,
    checkout: { paystackRef: string; amountPaid: number; currency: string },
  ) {
    const data = { ...checkout, status: PurchaseStatus.PENDING };
    const replaceUnpaid = () =>
      this.prisma.purchase.updateMany({
        where: { userId, bookId, status: { not: 'COMPLETED' } },
        data,
      });

    if ((await replaceUnpaid()).count > 0) return;
    try {
      await this.prisma.purchase.create({ data: { userId, bookId, ...data } });
    } catch (err: any) {
      if (err?.code !== 'P2002') throw err;
      // The row exists: a double-click just created it, or it is already paid.
      if ((await replaceUnpaid()).count === 0) {
        throw new BadRequestException('You already own this book');
      }
    }
  }

  async handleWebhook(rawBody: string, signature: string) {
    if (!this.paystack.validateWebhook(rawBody, signature)) {
      this.logger.warn('Rejected a Paystack webhook with an invalid signature');
      throw new BadRequestException('Invalid webhook signature');
    }
    const event = JSON.parse(rawBody);
    if (event.event === 'charge.success') {
      await this.settle(event.data);
    }
    return { received: true };
  }

  async verifyAndComplete(reference: string) {
    const tx = await this.paystack.verifyTransaction(reference);
    if (IN_PROGRESS_STATUSES.includes(tx.status)) {
      throw new ConflictException('Payment is still being processed');
    }
    if (tx.status !== 'success') throw new BadRequestException('Payment not successful');

    const { purchase } = await this.settle(tx);
    if (purchase?.status !== 'COMPLETED') {
      throw new BadRequestException('Payment received but it needs a manual review. Please contact us.');
    }
    return purchase;
  }

  /**
   * Applies a successful Paystack transaction to its purchase.
   *
   * `paystackRef` only holds the newest checkout, so a payment made on an
   * earlier one is matched through the userId + bookId in its metadata.
   * Anything that can't be applied safely is returned with a `review` reason.
   */
  private async settle(tx: PaystackTransaction): Promise<SettleResult> {
    const include = { book: { select: { id: true, title: true } } };
    const { userId, bookId } = this.parseMetadata(tx.metadata);
    const amount = tx.amount / 100;

    const byReference = await this.prisma.purchase.findUnique({
      where: { paystackRef: tx.reference },
      include,
    });
    const purchase =
      byReference ??
      (userId && bookId
        ? await this.prisma.purchase.findUnique({
            where: { userId_bookId: { userId, bookId } },
            include,
          })
        : null);

    const review = (reason: string): SettleResult => {
      this.logger.warn(`Payment ${tx.reference} needs review: ${reason}`);
      return { purchase, completed: false, review: reason };
    };

    if (!purchase) return review('No matching purchase in the database');
    if (purchase.status === 'COMPLETED' || purchase.status === 'REFUNDED') {
      if (byReference) return { purchase, completed: false };
      return review(
        purchase.status === 'COMPLETED'
          ? 'Purchase is already completed under another reference (possible double payment)'
          : 'Purchase is marked as refunded',
      );
    }
    // Metadata can be set by whoever starts a transaction, so unlike a
    // reference we issued it isn't proof that the right price was charged.
    if (!byReference && (amount < purchase.amountPaid || tx.currency !== purchase.currency)) {
      return review(
        `Paid ${tx.currency} ${amount}, expected ${purchase.currency} ${purchase.amountPaid}`,
      );
    }

    const { count } = await this.prisma.purchase.updateMany({
      where: { id: purchase.id, status: { in: ['PENDING', 'FAILED'] } },
      data: {
        status: 'COMPLETED',
        paystackRef: tx.reference,
        amountPaid: amount,
        currency: tx.currency,
      },
    });
    const current = await this.prisma.purchase.findUnique({ where: { id: purchase.id }, include });
    return { purchase: current, completed: count > 0 };
  }

  private parseMetadata(metadata: unknown): { userId?: string; bookId?: string } {
    let value: any = metadata;
    if (typeof value === 'string') {
      try {
        value = JSON.parse(value);
      } catch {
        return {};
      }
    }
    return {
      userId: typeof value?.userId === 'string' ? value.userId : undefined,
      bookId: typeof value?.bookId === 'string' ? value.bookId : undefined,
    };
  }

  /** Best effort: a Paystack outage must not block checkout or the library. */
  private async recheckPending(reference: string): Promise<boolean> {
    try {
      const tx = await this.paystack.verifyTransaction(reference, 5000);
      if (tx.status !== 'success') return false;
      return (await this.settle(tx)).purchase?.status === 'COMPLETED';
    } catch (err: any) {
      this.logger.warn(`Could not recheck payment ${reference}: ${err?.message}`);
      return false;
    }
  }

  /** Completes every unpaid purchase that Paystack has a successful payment for. */
  async syncWithPaystack() {
    const transactions = await this.paystack.listSuccessfulTransactions();
    const summary = (tx: PaystackTransaction) => ({
      reference: tx.reference,
      email: tx.customer?.email ?? null,
      amount: tx.amount / 100,
      currency: tx.currency,
      paidAt: tx.paid_at ?? null,
    });
    const completed: ReturnType<typeof summary>[] = [];
    const needsReview: (ReturnType<typeof summary> & { reason: string })[] = [];

    for (const tx of transactions) {
      const result = await this.settle(tx);
      if (result.completed) completed.push(summary(tx));
      else if (result.review) needsReview.push({ ...summary(tx), reason: result.review });
    }
    return { checked: transactions.length, completed, needsReview };
  }

  async listForAdmin({ search, status, page = 1 }: ListPurchasesDto) {
    const contains = { contains: search, mode: 'insensitive' as const };
    const where: Prisma.PurchaseWhereInput = {
      ...(status ? { status } : {}),
      ...(search
        ? {
            OR: [
              { paystackRef: contains },
              { user: { email: contains } },
              { user: { name: contains } },
              { book: { title: contains } },
            ],
          }
        : {}),
    };
    const [total, items] = await Promise.all([
      this.prisma.purchase.count({ where }),
      this.prisma.purchase.findMany({
        where,
        include: ADMIN_INCLUDE,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: (page - 1) * ADMIN_PAGE_SIZE,
        take: ADMIN_PAGE_SIZE,
      }),
    ]);
    return { items, total, page, pageCount: Math.max(1, Math.ceil(total / ADMIN_PAGE_SIZE)) };
  }

  async updateForAdmin(id: string, { status, amountPaid, paystackRef }: UpdatePurchaseDto) {
    try {
      return await this.prisma.purchase.update({
        where: { id },
        data: { status, amountPaid, paystackRef },
        include: ADMIN_INCLUDE,
      });
    } catch (err: any) {
      if (err?.code === 'P2025') throw new NotFoundException('Purchase not found');
      if (err?.code === 'P2002') {
        throw new ConflictException('Another purchase already uses this reference');
      }
      throw err;
    }
  }

  async getUserLibrary(userId: string) {
    // Recover payments whose webhook or browser redirect never reached us.
    const pending = await this.prisma.purchase.findMany({
      where: { userId, status: 'PENDING', updatedAt: { gte: new Date(Date.now() - RECHECK_WINDOW_MS) } },
      select: { paystackRef: true },
      orderBy: { updatedAt: 'desc' },
      take: 5,
    });
    await Promise.all(pending.map((p) => this.recheckPending(p.paystackRef)));

    const purchases = await this.prisma.purchase.findMany({
      where: { userId, status: 'COMPLETED' },
      include: { book: { select: { id: true, title: true, author: true, coverStorageKey: true, durationSec: true, currency: true, price: true } } },
      orderBy: { createdAt: 'desc' },
    });

    return purchases.map((purchase) => ({
      ...purchase,
      book: {
        ...purchase.book,
        coverUrl: purchase.book.coverStorageKey
          ? this.storage.getPublicUrl(purchase.book.coverStorageKey)
          : null,
      },
    }));
  }

  async hasPurchased(userId: string, bookId: string): Promise<boolean> {
    const p = await this.prisma.purchase.findUnique({
      where: { userId_bookId: { userId, bookId } },
    });
    return p?.status === 'COMPLETED';
  }
}
