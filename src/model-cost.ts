import { apiEquivalentCostMicros, BudgetInputError } from './budget';
import type { TokenUsage, TokenPrice } from './contracts';

export const modelCostEvidenceRanks = {
  reservation: 0,
  'local-estimate': 1,
  'actual-tokens': 2,
  'provider-cost': 3,
} as const;
export type ModelCostSource = keyof typeof modelCostEvidenceRanks;
export interface ModelCostEvidence {
  source: ModelCostSource;
  costMicros: number;
  usage?: TokenUsage;
}
export function resolveModelCost(input: {
  reservationMicros: number;
  verifiedCostMicros?: number;
  usage?: TokenUsage;
  price?: TokenPrice;
  localEstimate?: TokenUsage;
}): ModelCostEvidence {
  const cost = input.verifiedCostMicros ?? input.reservationMicros;
  if (!Number.isSafeInteger(cost) || cost < 0 || cost > 1_000_000_000_000_000) throw new BudgetInputError('Invalid model cost');
  if (input.verifiedCostMicros !== undefined) {
    if (input.usage) apiEquivalentCostMicros(input.usage, { inputMicrosPerMillionTokens: 0, outputMicrosPerMillionTokens: 0 });
    return { costMicros: cost, source: 'provider-cost', ...(input.usage && { usage: input.usage }) };
  }
  if (input.usage && input.price) return { costMicros: apiEquivalentCostMicros(input.usage, input.price), source: 'actual-tokens', usage: input.usage };
  if (input.localEstimate && input.price) return { costMicros: apiEquivalentCostMicros(input.localEstimate, input.price), source: 'local-estimate', usage: input.localEstimate };
  const measured = input.usage;
  if (measured) apiEquivalentCostMicros(measured, { inputMicrosPerMillionTokens: 0, outputMicrosPerMillionTokens: 0 });
  // Retain verified directional token counts even when an applicable price is missing.
  return { costMicros: cost, source: 'reservation', ...(measured && {usage: measured}) };
}

export function aggregateModelCosts(calls: readonly (ModelCostEvidence & { callId: string })[], reservationMicros: number): ModelCostEvidence {
  const unique = new Map<string, ModelCostEvidence>();
  for (const call of calls) {
    const previous = unique.get(call.callId);
    if (!previous || modelCostEvidenceRanks[call.source] > modelCostEvidenceRanks[previous.source]) unique.set(call.callId, call);
  }
  const evidence = [...unique.values()];
  const missing = evidence.length === 0 || evidence.some(call => call.source === 'reservation');
  const total = evidence.filter(call => call.source !== 'reservation').reduce((sum, call) => sum + call.costMicros, 0);
  const costMicros = missing ? Math.max(total, reservationMicros) : total;
  if (!Number.isSafeInteger(costMicros) || costMicros < 0 || costMicros > 1_000_000_000_000_000) throw new BudgetInputError('Invalid aggregate model cost');
  const source = missing ? 'reservation'
    : evidence.reduce<ModelCostSource>((worst, call) => modelCostEvidenceRanks[call.source] < modelCostEvidenceRanks[worst] ? call.source : worst, 'provider-cost');
  return { costMicros, source };
}
