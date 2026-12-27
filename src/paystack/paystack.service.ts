import { BadGatewayException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';
import * as crypto from 'crypto';

export interface PaystackTransaction {
  reference: string;
  status: string;
  /** In the currency's subunit (kobo for NGN). */
  amount: number;
  currency: string;
  /** Paystack returns this as an object, a JSON string or an empty string. */
  metadata?: unknown;
  paid_at?: string | null;
  customer?: { email?: string };
}

@Injectable()
export class PaystackService {
  private readonly logger = new Logger(PaystackService.name);
  private readonly baseUrl = 'https://api.paystack.co';
  private readonly secret: string;

  constructor(private config: ConfigService) {
    this.secret = config.get('PAYSTACK_SECRET_KEY');
  }

  async initializeTransaction(email: string, amountKobo: number, bookId: string, userId: string, callbackUrl: string) {
    const { data } = await axios.post(
      `${this.baseUrl}/transaction/initialize`,
      { email, amount: amountKobo, metadata: { bookId, userId }, callback_url: callbackUrl },
      { headers: { Authorization: `Bearer ${this.secret}` } },
    );
    return data.data as { authorization_url: string; access_code: string; reference: string };
  }

  async verifyTransaction(reference: string, timeoutMs = 15000): Promise<PaystackTransaction> {
    try {
      const { data } = await axios.get(
        `${this.baseUrl}/transaction/verify/${encodeURIComponent(reference)}`,
        { headers: { Authorization: `Bearer ${this.secret}` }, timeout: timeoutMs },
      );
      return data.data;
    } catch (err: any) {
      const status = err?.response?.status;
      if (status === 400 || status === 404) {
        throw new NotFoundException('Paystack has no transaction with this reference');
      }
      this.logger.error(`Paystack verify failed for ${reference}: ${err?.message}`);
      throw new BadGatewayException('Could not reach Paystack, please try again');
    }
  }

  /** Every successful transaction on the account, newest first. */
  async listSuccessfulTransactions(): Promise<PaystackTransaction[]> {
    const perPage = 100;
    const all: PaystackTransaction[] = [];
    try {
      for (let page = 1; ; page++) {
        const { data } = await axios.get(`${this.baseUrl}/transaction`, {
          params: { status: 'success', perPage, page },
          headers: { Authorization: `Bearer ${this.secret}` },
          timeout: 30000,
        });
        const rows: PaystackTransaction[] = data.data ?? [];
        all.push(...rows);
        if (rows.length < perPage) return all;
      }
    } catch (err: any) {
      this.logger.error(`Paystack transaction list failed: ${err?.message}`);
      throw new BadGatewayException('Could not load transactions from Paystack, please try again');
    }
  }

  /**
   * Paystack signs webhooks with the account's secret key. It has no separate
   * webhook secret, so checking against anything else rejects every event.
   */
  validateWebhook(payload: string, signature?: string): boolean {
    if (!signature) return false;
    const expected = Buffer.from(
      crypto.createHmac('sha512', this.secret).update(payload).digest('hex'),
    );
    const received = Buffer.from(signature);
    return expected.length === received.length && crypto.timingSafeEqual(expected, received);
  }
}
