import { IsEnum, IsInt, IsNotEmpty, IsNumber, IsOptional, IsString, Min } from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { PurchaseStatus } from '@prisma/client';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class ListPurchasesDto {
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() search?: string;
  @ApiPropertyOptional({ enum: PurchaseStatus }) @IsOptional() @IsEnum(PurchaseStatus) status?: PurchaseStatus;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
}

export class UpdatePurchaseDto {
  @ApiPropertyOptional({ enum: PurchaseStatus }) @IsOptional() @IsEnum(PurchaseStatus) status?: PurchaseStatus;
  @ApiPropertyOptional() @IsOptional() @IsNumber() @Min(0) amountPaid?: number;
  @ApiPropertyOptional() @IsOptional() @Transform(trim) @IsString() @IsNotEmpty() paystackRef?: string;
}
