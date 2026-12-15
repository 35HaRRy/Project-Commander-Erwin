import type { SimulationBudget, Step, TokenPrice, TokenUsage } from './contracts';

export class BudgetInputError extends Error {}

const million = 1_000_000n;
export const simulationPrice: TokenPrice = {
  inputMicrosPerMillionTokens: 3_000_000,
  outputMicrosPerMillionTokens: 15_000_000,
};

const defaultStepTokens: Record<Step, TokenUsage> = {
  intake: { inputTokens: 500, outputTokens: 100 },
  triage: { inputTokens: 2_000, outputTokens: 500 },
  'clarity-gate': { inputTokens: 1_500, outputTokens: 300 },
  plan: { inputTokens: 8_000, outputTokens: 2_000 },
  implement: { inputTokens: 20_000, outputTokens: 4_000 },
  verify: { inputTokens: 5_000, outputTokens: 1_000 },
  'independent-review': { inputTokens: 8_000, outputTokens: 1_500 },
  'human-approval': { inputTokens: 500, outputTokens: 100 },
  'merge-and-deploy': { inputTokens: 1_000, outputTokens: 200 },
  'post-merge': { inputTokens: 2_000, outputTokens: 500 },
  close: { inputTokens: 500, outputTokens: 100 },
};

function wholeNumber(value: number, name: string, maximum = 1_000_000_000_000) {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) throw new BudgetInputError(`${name} must be a safe non-negative integer`);
  return value;
}

export function apiEquivalentCostMicros(usage: TokenUsage, price: TokenPrice): number {
  const inputTokens = BigInt(wholeNumber(usage.inputTokens, 'inputTokens'));
  const outputTokens = BigInt(wholeNumber(usage.outputTokens, 'outputTokens'));
  const inputRate = BigInt(wholeNumber(price.inputMicrosPerMillionTokens, 'inputMicrosPerMillionTokens'));
  const outputRate = BigInt(wholeNumber(price.outputMicrosPerMillionTokens, 'outputMicrosPerMillionTokens'));
  const micros = (inputTokens * inputRate + outputTokens * outputRate + million - 1n) / million;
  if (micros > BigInt(Number.MAX_SAFE_INTEGER)) throw new BudgetInputError('API-equivalent cost exceeds the supported range');
  return Number(micros);
}

export function defaultBudgetInput(): Required<Pick<SimulationBudget, 'globalAccountId' | 'globalCeilingMicros' | 'projectAccountId'
  | 'projectCeilingMicros' | 'taskCeilingMicros' | 'price'>> & Pick<SimulationBudget, 'steps' | 'approvalEvidenceUrl'> {
  return {
    globalAccountId: 'global:simulation',
    globalCeilingMicros: 1_000_000_000,
    projectAccountId: 'project:simulation',
    projectCeilingMicros: 100_000_000,
    taskCeilingMicros: 10_000_000,
    price: { ...simulationPrice },
  };
}

export function budgetInput(input?: SimulationBudget) {
  const defaults = defaultBudgetInput();
  return {
    ...defaults,
    ...input,
    price: { ...defaults.price, ...input?.price },
    steps: input?.steps,
    approvalEvidenceUrl: input?.approvalEvidenceUrl,
  };
}

export function costForStep(
  input: SimulationBudget | undefined,
  step: Step,
  kind: 'estimate' | 'actual',
  scenario: 'success' | 'fail' | 'retry' = 'success',
  terminalOutcome: 'succeeded' | 'failed' = 'succeeded',
): number {
  const budget = budgetInput(input);
  const configured = budget.steps?.find((item) => item.step === step);
  const estimated = {
    inputTokens: configured?.estimatedInputTokens ?? defaultStepTokens[step].inputTokens,
    outputTokens: configured?.estimatedOutputTokens ?? defaultStepTokens[step].outputTokens,
  };
  if (kind === 'estimate') return apiEquivalentCostMicros(estimated, budget.price);
  const actual = configured?.actualInputTokens !== undefined || configured?.actualOutputTokens !== undefined
    ? {
        inputTokens: configured.actualInputTokens ?? 0,
        outputTokens: configured.actualOutputTokens ?? 0,
      }
    : (() => {
        const ratio = terminalOutcome === 'failed' ? 0.6 : scenario === 'retry' ? 0.9 : 0.8;
        return {
          inputTokens: Math.floor(estimated.inputTokens * ratio),
          outputTokens: Math.floor(estimated.outputTokens * ratio),
        };
      })();
  return apiEquivalentCostMicros(actual, budget.price);
}

export function reservationCostForStep(input: SimulationBudget | undefined, step: Step): number {
  const estimate = costForStep(input, step, 'estimate');
  const configured = input?.steps?.find((item) => item.step === step);
  return configured?.actualInputTokens !== undefined || configured?.actualOutputTokens !== undefined
    ? Math.max(estimate, costForStep(input, step, 'actual'))
    : estimate;
}
