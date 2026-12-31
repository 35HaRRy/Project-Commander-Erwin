import type { Step } from './contracts';
import type { ControlScope, HoldType } from './emergency-controls';

export interface StepRestriction {
  scope: ControlScope;
  scopeKey: string;
  type: HoldType | 'step-disabled';
  step: Step | null;
  reason: string | null;
}

/** Pause Intake is for admission, not execution. Merge additionally depends on
 * both mandatory gates; disabling a gate must never be interpreted as skipping it. */
export function effectiveStepRestrictions(
  projectKey: string,
  step: Step,
  active: ReadonlyArray<StepRestriction>,
): StepRestriction[] {
  const applies = (restriction: StepRestriction) => restriction.scope === 'global' || restriction.scopeKey === projectKey;
  const rank = { 'emergency-stop': 0, 'emergency-pause': 1, 'step-disabled': 2, 'pause-intake': 3 };
  return active.filter(restriction => applies(restriction) && restriction.type !== 'pause-intake'
    && (restriction.type !== 'step-disabled' || restriction.step === step
      || (step === 'merge-and-deploy' && (restriction.step === 'independent-review' || restriction.step === 'human-approval'))))
    .sort((a, b) => rank[a.type] - rank[b.type] || (a.scope === b.scope ? 0 : a.scope === 'global' ? -1 : 1)
      || (a.step ?? '').localeCompare(b.step ?? ''));
}

export function stepConfirmation(scope: ControlScope, scopeKey: string, step: Step, disabled: boolean): string {
  return `${disabled ? 'disable' : 'enable'}-step:${scope === 'global' ? 'global' : scopeKey}:${step}`;
}
