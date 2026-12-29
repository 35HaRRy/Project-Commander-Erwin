import type { Effort } from './triage-rules';

export type VerificationCheckKind = 'tests' | 'lint' | 'security';
export type VerificationAssessmentStatus = 'passed' | 'failed' | 'retry';
export type VerificationLoopStatus = 'in-progress' | 'verified' | 'blocked' | 'failed';
export type VerificationCheckOutcome = 'passed' | 'failed' | 'pending' | 'transient' | 'missing';

export interface RequiredVerificationCheck {
  name: string;
  kind: VerificationCheckKind;
  appId?: number | null;
}

export interface VerificationTarget {
  number: number;
  url: string;
  title: string;
  branch: string;
}

export interface CiCheckObservation {
  name: string;
  appId?: number | null;
  headSha?: string | null;
  status?: string | null;
  conclusion?: string | null;
  state?: string | null;
  detail?: string | null;
  url?: string | null;
  observedAt?: string | null;
}

export interface AssessedVerificationCheck {
  name: string;
  kind: VerificationCheckKind;
  outcome: VerificationCheckOutcome;
  staleIgnored: number;
  detail: string;
  url: string | null;
  observedAt: string | null;
}

export interface VerificationFailure {
  name: string;
  kind: VerificationCheckKind;
  cause: 'check-failed' | 'missing-current-result';
  detail: string;
  url: string | null;
  staleIgnored: number;
}

export interface VerificationAssessment {
  headSha: string;
  status: VerificationAssessmentStatus;
  checks: AssessedVerificationCheck[];
  failures: VerificationFailure[];
  retryReasons: string[];
  staleIgnored: number;
}

export interface CiVerificationProvider {
  getCurrentHeadSha(target: VerificationTarget): Promise<string>;
  listChecks(headSha: string, target: VerificationTarget): Promise<CiCheckObservation[]>;
}

export class TransientVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransientVerificationError';
  }
}

function normalizeName(value: string): string {
  return value.trim().toLowerCase();
}

function bounded(value: string | null | undefined, fallback: string): string {
  const text = (value ?? '').replace(/\s+/g, ' ').trim();
  return (text || fallback).slice(0, 500);
}

function observationTime(value: CiCheckObservation): number {
  const time = value.observedAt ? Date.parse(value.observedAt) : Number.NaN;
  return Number.isFinite(time) ? time : 0;
}

function latestByName(observations: readonly CiCheckObservation[]): Map<string, CiCheckObservation[]> {
  const grouped = new Map<string, CiCheckObservation[]>();
  for (const observation of observations) {
    const key = normalizeName(observation.name ?? '');
    if (!key) continue;
    const list = grouped.get(key) ?? [];
    list.push(observation);
    grouped.set(key, list);
  }
  return grouped;
}

function outcomeFor(observation: CiCheckObservation): VerificationCheckOutcome {
  const status = (observation.status ?? '').trim().toLowerCase();
  const conclusion = (observation.conclusion ?? '').trim().toLowerCase();
  const state = (observation.state ?? '').trim().toLowerCase();
  if (state === 'success') return 'passed';
  if (state === 'failure') return 'failed';
  if (state === 'error') return 'transient';
  if (state === 'pending') return 'pending';
  if (['success', 'neutral', 'skipped'].includes(conclusion)) return 'passed';
  if (['failure', 'action_required'].includes(conclusion)) return 'failed';
  if (['timed_out', 'startup_failure', 'cancelled'].includes(conclusion)) return 'transient';
  if (['completed', 'success'].includes(status) && !conclusion) return 'passed';
  if (['queued', 'in_progress', 'requested', 'waiting', 'pending'].includes(status)) return 'pending';
  return 'pending';
}

function failureDetail(check: AssessedVerificationCheck, attempts: number): string {
  if (check.outcome === 'missing') {
    return `${check.name} did not report a current result after ${attempts} attempts; ${check.staleIgnored} stale result${check.staleIgnored === 1 ? '' : 's'} ignored`;
  }
  return `${check.name} did not reach a current successful result after ${attempts} attempts (${check.outcome}: ${check.detail})`;
}

export function assessCiChecks(input: {
  headSha: string;
  requiredChecks: readonly RequiredVerificationCheck[];
  observations: readonly CiCheckObservation[];
}): VerificationAssessment {
  const grouped = latestByName(input.observations);
  const checks: AssessedVerificationCheck[] = [];
  const failures: VerificationFailure[] = [];
  const retryReasons: string[] = [];
  let staleIgnored = 0;

  for (const required of input.requiredChecks) {
    const candidates = (grouped.get(normalizeName(required.name)) ?? [])
      .filter((candidate) => required.appId == null || candidate.appId === required.appId);
    const stale = candidates.filter((candidate) => candidate.headSha && candidate.headSha !== input.headSha);
    const current = candidates
      .filter((candidate) => candidate.headSha === input.headSha)
      .sort((a, b) => observationTime(a) - observationTime(b))
      .at(-1);
    staleIgnored += stale.length;
    if (!current) {
      const check: AssessedVerificationCheck = {
        name: required.name,
        kind: required.kind,
        outcome: 'missing',
        staleIgnored: stale.length,
        detail: `No current ${required.kind} result for ${input.headSha}`,
        url: null,
        observedAt: null,
      };
      checks.push(check);
      retryReasons.push(`${required.name} has no current result`);
      continue;
    }
    const outcome = outcomeFor(current);
    const check: AssessedVerificationCheck = {
      name: required.name,
      kind: required.kind,
      outcome,
      staleIgnored: stale.length,
      detail: bounded(current.detail, `${required.name} ${outcome}`),
      url: current.url ?? null,
      observedAt: current.observedAt ?? null,
    };
    checks.push(check);
    if (outcome === 'failed') {
      failures.push({
        name: required.name,
        kind: required.kind,
        cause: 'check-failed',
        detail: check.detail,
        url: check.url,
        staleIgnored: check.staleIgnored,
      });
    } else if (outcome !== 'passed') {
      retryReasons.push(`${required.name} is ${outcome}`);
    }
  }

  return {
    headSha: input.headSha,
    status: failures.length ? 'failed' : retryReasons.length ? 'retry' : 'passed',
    checks,
    failures,
    retryReasons,
    staleIgnored,
  };
}

export function verificationBackoffMs(attempt: number): number {
  return Math.min(60_000, 5_000 * (2 ** Math.max(0, attempt - 1)));
}

async function defaultSleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function failedAfterRetries(assessment: VerificationAssessment, attempts: number): VerificationAssessment {
  const transientFailures = assessment.checks
    .filter((check) => check.outcome !== 'passed' && !assessment.failures.some((failure) => failure.name === check.name))
    .map((check) => ({
      name: check.name,
      kind: check.kind,
      cause: 'missing-current-result' as const,
      detail: failureDetail(check, attempts),
      url: check.url,
      staleIgnored: check.staleIgnored,
    }));
  return {
    ...assessment,
    status: 'failed',
    failures: [...assessment.failures, ...transientFailures],
    retryReasons: [],
  };
}

export async function collectCiAssessment(input: {
  provider: CiVerificationProvider;
  target?: VerificationTarget;
  requiredChecks: readonly RequiredVerificationCheck[];
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<VerificationAssessment> {
  const target = input.target ?? { number: 0, url: '', title: '', branch: '' };
  const maxAttempts = input.maxAttempts ?? 10;
  const sleep = input.sleep ?? defaultSleep;
  let headSha = '';
  let latest: VerificationAssessment | null = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const currentHeadSha = await input.provider.getCurrentHeadSha(target);
      if (currentHeadSha !== headSha) {
        headSha = currentHeadSha;
        latest = null;
      }
      const observations = await input.provider.listChecks(headSha, target);
      const confirmedHeadSha = await input.provider.getCurrentHeadSha(target);
      if (confirmedHeadSha !== headSha) {
        headSha = confirmedHeadSha;
        latest = null;
      } else {
        const assessment = assessCiChecks({ headSha, requiredChecks: input.requiredChecks, observations });
        if (assessment.status !== 'retry') return assessment;
        latest = assessment;
      }
    } catch (error) {
      if (!(error instanceof TransientVerificationError)) throw error;
      if (attempt === maxAttempts) throw error;
    }
    if (attempt < maxAttempts) await sleep(verificationBackoffMs(attempt));
  }
  if (!latest) throw new TransientVerificationError('CI verification did not produce an assessment.');
  return failedAfterRetries(latest, maxAttempts);
}

const effortOrder: readonly Effort[] = ['low', 'medium', 'high'];

export function correctionEffort(baseEffort: Effort, round: number): Effort {
  const index = effortOrder.indexOf(baseEffort);
  return effortOrder[Math.min(effortOrder.length - 1, index + round)];
}

export function createVerificationHandoff(input: {
  target: VerificationTarget;
  round: number;
  assessment: VerificationAssessment;
  finalRound?: boolean;
}): string {
  const failureLines = input.assessment.failures.map((failure) => {
    const evidence = failure.url ? ` Evidence: ${failure.url}` : '';
    return `- ${failure.kind}/${failure.name}: ${failure.detail}.${evidence}`;
  });
  return [
    `CI verification round ${input.round} failed for PR #${input.target.number} (${input.target.title}) at current head ${input.assessment.headSha}.`,
    `Only current-head results were used; ${input.assessment.staleIgnored} stale result${input.assessment.staleIgnored === 1 ? '' : 's'} ignored.`,
    'Actionable failures:',
    ...failureLines,
    `Correct the implementation on the same branch/PR (${input.target.branch}); do not create a new Run or replacement PR. Preserve the approved write scope and include the failing evidence in the correction.`,
    ...(input.finalRound ? ['The three-round limit is now reached; escalate this handoff to the supervisor instead of starting another correction.'] : []),
  ].join('\n').slice(0, 4_000);
}

export interface VerificationCorrectionRequest {
  target: VerificationTarget;
  round: number;
  effort: Effort;
  handoff: string;
  assessment: VerificationAssessment;
}

export interface VerificationCorrectionResult {
  status: 'corrected' | 'not-corrected';
  headSha: string | null;
  summary: string;
}

export interface VerificationRoundRecord {
  round: number;
  effort: Effort;
  assessment: VerificationAssessment;
  handoff: string | null;
  correction: VerificationCorrectionResult | null;
  superseded?: boolean;
}

export interface VerificationEscalation {
  status: 'blocked';
  round: number;
  target: VerificationTarget;
  failures: VerificationFailure[];
  handoff: string;
  surfacedAt: string;
}

export interface VerificationLoopRecord {
  status: VerificationLoopStatus;
  currentRound: number;
  target: VerificationTarget;
  baseEffort: Effort;
  requiredChecks: RequiredVerificationCheck[];
  rounds: VerificationRoundRecord[];
  detail: string;
  supervisorEscalation: VerificationEscalation | null;
}

export async function runVerificationLoop(input: {
  target: VerificationTarget;
  baseEffort: Effort;
  requiredChecks: readonly RequiredVerificationCheck[];
  provider: CiVerificationProvider;
  corrector: (request: VerificationCorrectionRequest) => Promise<VerificationCorrectionResult>;
  supervisor: { surface(escalation: VerificationEscalation): Promise<void> };
  persist?: (record: VerificationLoopRecord) => Promise<void> | void;
  sleep?: (ms: number) => Promise<void>;
  maxCiAttempts?: number;
  now?: () => Date;
  resume?: VerificationLoopRecord | null;
  preservedRounds?: readonly VerificationRoundRecord[];
  allowExtraRound?: boolean;
}): Promise<VerificationLoopRecord> {
  const completedRounds = [
    ...(input.preservedRounds ?? []).map((round) => ({ ...structuredClone(round), superseded: true })),
    ...(input.resume?.rounds ?? [])
      .filter((round) => round.correction || round.superseded)
      .map((round) => structuredClone(round)),
  ];
  const firstRound = (completedRounds.at(-1)?.round ?? 0) + 1;
  const effectiveMaxRounds = input.allowExtraRound ? Math.max(3, firstRound) : 3;
  const record: VerificationLoopRecord = {
    status: 'in-progress',
    currentRound: firstRound,
    target: input.target,
    baseEffort: input.baseEffort,
    requiredChecks: input.requiredChecks.map((check) => ({ ...check })),
    rounds: completedRounds,
    detail: completedRounds.length ? 'CI verification resumed after an activity retry' : 'CI verification started',
    supervisorEscalation: null,
  };
  const persist = async () => { await input.persist?.(structuredClone(record)); };
  await persist();

  if (firstRound > effectiveMaxRounds) {
    record.status = 'blocked';
    record.currentRound = effectiveMaxRounds;
    record.detail = `PR #${input.target.number} reached Blocked after the three-round verification limit`;
    const assessment = completedRounds.at(-1)?.assessment;
    const escalation: VerificationEscalation = {
      status: 'blocked',
      round: 3,
      target: input.target,
      failures: structuredClone(assessment?.failures ?? []),
      handoff: 'CI verification already used its three rounds; a changed PR head requires supervisor intervention rather than another automatic round',
      surfacedAt: (input.now?.() ?? new Date()).toISOString(),
    };
    record.supervisorEscalation = escalation;
    await persist();
    await input.supervisor.surface(structuredClone(escalation));
    return structuredClone(record);
  }

  for (let round = firstRound; round <= effectiveMaxRounds; round += 1) {
    record.currentRound = round;
    const assessment = await collectCiAssessment({
      provider: input.provider,
      target: input.target,
      requiredChecks: input.requiredChecks,
      maxAttempts: input.maxCiAttempts ?? 10,
      sleep: input.sleep,
    });
    const effort = correctionEffort(input.baseEffort, round);
    const roundRecord: VerificationRoundRecord = {
      round,
      effort,
      assessment,
      handoff: null,
      correction: null,
    };
    record.rounds.push(roundRecord);

    if (assessment.status === 'passed') {
      record.status = 'verified';
      record.detail = `PR #${input.target.number} passed tests, lint and security verification at ${assessment.headSha} in round ${round}`;
      await persist();
      return structuredClone(record);
    }

    const finalRound = round === effectiveMaxRounds;
    const handoff = createVerificationHandoff({ target: input.target, round, assessment, finalRound });
    roundRecord.handoff = handoff;
    record.detail = `CI verification round ${round} failed for PR #${input.target.number}`;
    await persist();

    if (finalRound) {
      record.status = 'blocked';
      record.detail = `PR #${input.target.number} reached Blocked after the three-round verification limit`;
      const escalation: VerificationEscalation = {
        status: 'blocked',
        round,
        target: input.target,
        failures: structuredClone(assessment.failures),
        handoff,
        surfacedAt: (input.now?.() ?? new Date()).toISOString(),
      };
      record.supervisorEscalation = escalation;
      await persist();
      await input.supervisor.surface(structuredClone(escalation));
      return structuredClone(record);
    }

    const correction = await input.corrector({
      target: input.target,
      round,
      effort,
      handoff,
      assessment: structuredClone(assessment),
    });
    roundRecord.correction = correction;
    record.detail = correction.status === 'corrected'
      ? `CI correction round ${round} returned PR #${input.target.number} to implementation at ${effort} effort`
      : `CI correction round ${round} did not produce a corrected PR`;
    await persist();
    if (correction.status !== 'corrected' || !correction.headSha) {
      record.status = 'failed';
      record.detail = `Correction round ${round} did not produce a new current PR head`;
      await persist();
      return structuredClone(record);
    }
  }
  throw new Error('Verification loop exited before the three-round limit.');
}
