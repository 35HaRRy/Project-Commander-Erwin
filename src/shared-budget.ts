import { apiEquivalentCostMicros, BudgetInputError } from './budget';
import type { TokenPrice, TokenUsage } from './contracts';

export const budgetBillingModes = ['subscription', 'api'] as const;
export type BudgetBillingMode = (typeof budgetBillingModes)[number];

export const MIN_BUDGET_BUFFER_PERCENT = 10;
export const MAX_BUDGET_BUFFER_PERCENT = 15;
export const DEFAULT_SHARED_BUFFER_PERCENT = 10;

const periodMonthPattern = /^([0-9]{4})-(0[1-9]|1[0-2])$/;

export interface ApiEquivalentCharge {
  billingMode: BudgetBillingMode;
  costMicros: number;
  inputTokens: number;
  outputTokens: number;
  provider?: string;
  model?: string;
}

export function validateBillingMode(value: string | undefined): BudgetBillingMode {
  if (value === undefined) return 'subscription';
  if (value === 'subscription' || value === 'api') return value;
  throw new BudgetInputError(`billingMode must be one of: ${budgetBillingModes.join(', ')}`);
}

export function validateBufferPercent(value: number): number {
  if (!Number.isInteger(value) || value < MIN_BUDGET_BUFFER_PERCENT || value > MAX_BUDGET_BUFFER_PERCENT) {
    throw new BudgetInputError(
      `bufferPercent must be an integer between ${MIN_BUDGET_BUFFER_PERCENT} and ${MAX_BUDGET_BUFFER_PERCENT}`,
    );
  }
  return value;
}

export function validateStoredBufferPercent(value: number | undefined): number {
  if (value === undefined || value === 0) return 0;
  return validateBufferPercent(value);
}

export function bufferReserveMicros(ceilingMicros: number, bufferPercent: number): number {
  const validBuffer = validateStoredBufferPercent(bufferPercent);
  if (validBuffer === 0 || ceilingMicros <= 0) return 0;
  return Number((BigInt(ceilingMicros) * BigInt(validBuffer) + 99n) / 100n);
}

export function newWorkLimitMicros(ceilingMicros: number, bufferPercent: number): number {
  return Math.max(0, ceilingMicros - bufferReserveMicros(ceilingMicros, bufferPercent));
}

export function warningThresholdMicros(effectiveCeilingMicros: number): number {
  if (effectiveCeilingMicros <= 0) return 0;
  return Number((BigInt(effectiveCeilingMicros) * 4n + 4n) / 5n);
}

export function isWarningReached(committedMicros: number, effectiveCeilingMicros: number): boolean {
  return effectiveCeilingMicros > 0 && BigInt(committedMicros) * 5n >= BigInt(effectiveCeilingMicros) * 4n;
}

export function isBufferReached(committedMicros: number, ceilingMicros: number, bufferPercent: number): boolean {
  const validBuffer = validateStoredBufferPercent(bufferPercent);
  if (validBuffer === 0) return false;
  return committedMicros > newWorkLimitMicros(ceilingMicros, validBuffer);
}

export function chargeApiEquivalentUsage(input: {
  billingMode?: BudgetBillingMode;
  usage: TokenUsage;
  price: TokenPrice;
  provider?: string;
  model?: string;
}): ApiEquivalentCharge {
  const billingMode = validateBillingMode(input.billingMode);
  const costMicros = apiEquivalentCostMicros(input.usage, input.price);
  return {
    billingMode,
    costMicros,
    inputTokens: input.usage.inputTokens,
    outputTokens: input.usage.outputTokens,
    ...(input.provider ? { provider: input.provider } : {}),
    ...(input.model ? { model: input.model } : {}),
  };
}

export function validatePeriodMonth(value: string): string {
  if (!periodMonthPattern.test(value)) {
    throw new BudgetInputError('periodMonth must be formatted as YYYY-MM');
  }
  return value;
}

export function nextPeriodMonth(periodMonth: string): string {
  const match = periodMonthPattern.exec(validatePeriodMonth(periodMonth));
  if (!match) throw new BudgetInputError('periodMonth must be formatted as YYYY-MM');
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month === 12) return `${String(year + 1).padStart(4, '0')}-01`;
  return `${String(year).padStart(4, '0')}-${String(month + 1).padStart(2, '0')}`;
}

export function currentUtcPeriodMonth(now = new Date()): string {
  return `${String(now.getUTCFullYear()).padStart(4, '0')}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}
