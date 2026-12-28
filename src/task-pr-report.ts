import { steps, type Step } from './contracts';
import type { Effort, ExecutionMode, Tier } from './triage-rules';
import type { ReviewSeverity } from './independent-review';

export type ReportRole =
  | 'planner'
  | 'implementer'
  | 'test-writer'
  | 'reviewer'
  | 'ops-triage'
  | 'retro'
  | 'orchestrator';

export type ReportOutcome = 'merged' | 'rejected' | 'failed' | 'cancelled' | 'in-progress';

export type FailureCategory =
  | 'transient'
  | 'deterministic'
  | 'permanent'
  | 'budget'
  | 'human-rejection'
  | 'cancelled'
  | null;

export interface LeadEventEvidence {
  jiraKey: string;
  run: number;
  workflowId: string;
  executionId: string;
  stepNumber: number;
  step: string;
  outcome: string;
  occurredAt: string;
  durationMs: number | null;
  simulated?: boolean;
  detail: string;
}

export interface TriageDecisionEvidence {
  decisionPoint: string;
  outcome: {
    workType?: string | null;
    risk?: {
      isRisky?: boolean;
      label?: string | null;
      requiresPlanApproval?: boolean;
      requiresTestWriter?: boolean;
    } | null;
    executionMode?: {
      mode?: ExecutionMode | string;
      provisional?: boolean;
    } | null;
    routing?: {
      requestedTier?: Tier | string;
      tier?: Tier | string;
      effort?: Effort | string;
      model?: string;
      provider?: string;
    } | null;
  };
}

export interface BudgetReservationEvidence {
  reservationId: string;
  jiraKey: string;
  run: number;
  stepNumber: number;
  step: string;
  actualCostMicros: number | null;
  status: string;
  terminalOutcome: string | null;
  provider?: string | null;
  model?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
}

export interface RoutingSessionEvidence {
  sessionId: string;
  jiraKey: string;
  run: number;
  stepNumber: number;
  role: Exclude<ReportRole, 'orchestrator'>;
  attemptNumber: number;
  round: number;
  tier: Tier | string;
  effort: Effort | string;
  model: string;
  provider: string;
  status: string;
  createdAt?: string | null;
  closedAt?: string | null;
}

export interface RoutingInterventionEvidence {
  interventionId: string;
  stepNumber: number;
  role: string;
  trigger: string;
  reason: string;
  failureContext?: string | null;
  createdAt: string;
}

export interface ImplementationEvidence {
  status: string;
  pullRequest?: {
    number?: number;
    url?: string;
    title?: string;
    branch?: string;
    headSha?: string;
    repository?: string;
    changedFiles?: string[];
    linesAdded?: number;
    linesDeleted?: number;
    additions?: number;
    deletions?: number;
  } | null;
  modelUsage?: {
    inputTokens?: number;
    outputTokens?: number;
    costMicros?: number;
    model?: string;
    provider?: string;
  } | null;
}

export interface VerificationEvidence {
  status: string;
  currentRound: number;
  rounds: {
    round: number;
    assessment?: {
      headSha?: string;
      status?: string;
      failures?: { name?: string; kind?: string; cause?: string; detail?: string }[];
    } | null;
  }[];
  supervisorEscalation?: {
    reason?: string;
    detail?: string;
    surfacedAt?: string;
  } | null;
}

export interface IndependentReviewEvidence {
  status: string;
  currentRound: number;
  reviewerProvider?: string | null;
  reviewerTier?: string | null;
  rounds: {
    round: number;
    implementationTier?: string;
    reviewerTier?: string;
    review?: {
      status?: string;
      reviewedHeadSha?: string | null;
      findings?: {
        severity?: ReviewSeverity | string;
        location?: { path?: string; line?: number };
        detail?: string;
      }[];
    } | null;
    correction?: {
      status?: string;
      headSha?: string | null;
      tier?: string;
    } | null;
    superseded?: boolean;
  }[];
  supervisorEscalation?: {
    reason?: string;
    detail?: string;
    surfacedAt?: string;
  } | null;
}

export interface PrApprovalEvidence {
  status: string;
  currentRound: number;
  pullRequest?: {
    number?: number;
    url?: string;
    title?: string;
    branch?: string;
    headSha?: string;
  } | null;
  rounds: {
    round: number;
    revision: string;
    requestedAt?: string | null;
    status: string;
    decision?: {
      actor?: string;
      action?: string;
      reason?: string | null;
      decidedAt?: string | null;
    } | null;
  }[];
}

export interface HumanDecisionRequestEvidence {
  gate: string;
  revision: string;
  decisionRound: number;
  requestedAt: string;
}

export interface HumanDecisionEvidence {
  gate: string;
  revision: string;
  decisionRound: number;
  actor: string;
  action: string;
  reason: string | null;
  decidedAt: string;
}

export interface BudgetDecisionEvidence {
  decisionId: string;
  stepNumber?: number | null;
  action: string;
  actor: string;
  reason: string | null;
  decidedAt: string;
}

export interface PostMergeEvidence {
  status: string;
  mergeEvent?: {
    eventId?: string;
    repository?: string;
    pullRequest?: {
      number?: number;
      url?: string;
      title?: string;
      branch?: string;
      headSha?: string;
    };
    mergedRevision?: string;
    mergeCommitSha?: string | null;
    mergedAt?: string;
  } | null;
  metrics?: {
    changedFiles?: string[];
    linesAdded?: number;
    linesDeleted?: number;
    outcome?: string;
  } | null;
}

export interface CancellationEvidence {
  actor: string;
  reason: string | null;
  scope: string;
  requestedAt: string;
}

export interface MemoryProposalEvidence {
  proposalFingerprint: string;
  proposalKind: string;
  category: string;
}

export interface SkillInvocationEvidence {
  idempotencyKey: string;
  jiraKey: string;
  run: number;
  projectKey: string;
  stepNumber: number;
  step: string;
  role: Exclude<ReportRole, 'orchestrator'>;
  skillName: string;
  model?: string | null;
  provider?: string | null;
  occurredAt: string;
}

export interface RunEvidenceInput {
  jiraKey: string;
  run: number;
  workflowId: string;
  executionId: string;
  readyAt?: string | null;
  leadEvents: LeadEventEvidence[];
  triageDecisions: TriageDecisionEvidence[];
  budgetReservations: BudgetReservationEvidence[];
  routingSessions: RoutingSessionEvidence[];
  routingInterventions: RoutingInterventionEvidence[];
  implementation: ImplementationEvidence | null;
  verification: VerificationEvidence | null;
  independentReview: IndependentReviewEvidence | null;
  prApproval: PrApprovalEvidence | null;
  humanDecisionRequests: HumanDecisionRequestEvidence[];
  humanDecisions: HumanDecisionEvidence[];
  budgetDecisions: BudgetDecisionEvidence[];
  postMerge: PostMergeEvidence | null;
  cancellation: CancellationEvidence | null;
  memoryProposals: MemoryProposalEvidence[];
  skillInvocations: SkillInvocationEvidence[];
}

export interface TokenTotals {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface TaskStatisticsRow {
  jiraKey: string;
  run: number;
  project: string;
  type: string | null;
  risk: boolean;
  riskLabel: string | null;
  mode: string | null;
  tier: string | null;
  model: string | null;
  effort: string | null;
  start: string | null;
  end: string | null;
  durationMs: number;
  tokens: TokenTotals;
  costMicros: number;
  retries: number;
  reviewRounds: number;
  ciPassedFirstTime: boolean | null;
  humanInterventions: number;
  outcome: ReportOutcome;
  failureCategory: FailureCategory;
  memoryProposals: number;
}

export interface StepTimingEntry {
  stepNumber: number;
  step: string;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number;
  outcome: string;
  detail: string;
}

export interface ModelEffortStepEntry {
  stepNumber: number;
  step: string;
  role: ReportRole;
  provider: string;
  model: string;
  tier: string | null;
  effort: string | null;
  attempts: number;
}

export interface ReviewerFindingsBySeverity {
  critical: number;
  major: number;
  minor: number;
  note: number;
  total: number;
}

export interface HumanRejectionEntry {
  gate: string;
  revision: string;
  decisionRound: number;
  actor: string;
  reason: string | null;
  decidedAt: string;
}

export interface EscalationEntry {
  source: 'verification' | 'independent-review' | 'provider-routing' | 'budget';
  step: string;
  reason: string;
  detail: string;
  occurredAt: string | null;
}

export interface PrReport {
  jiraKey: string;
  run: number;
  project: string;
  pullRequest: {
    number: number;
    url: string;
    title: string;
    branch: string;
    headSha: string | null;
    repository: string | null;
    mergedAt: string | null;
    mergeCommitSha: string | null;
  } | null;
  completionTimeMs: number | null;
  timePerStep: StepTimingEntry[];
  leadTimeMs: number | null;
  agentWorkingTimeMs: number;
  humanWaitingTimeMs: number;
  reviewRounds: number;
  ciRuns: number;
  ciFailures: number;
  rework: {
    totalRounds: number;
    ciCorrectionRounds: number;
    reviewCorrectionRounds: number;
    humanRejectionRounds: number;
  };
  tokens: TokenTotals;
  costMicros: number;
  modelEffortPerStep: ModelEffortStepEntry[];
  filesChanged: number;
  changedFiles: string[];
  linesChanged: {
    added: number | null;
    deleted: number | null;
    total: number | null;
  };
  reviewerFindingsBySeverity: ReviewerFindingsBySeverity;
  humanRejections: HumanRejectionEntry[];
  escalations: EscalationEntry[];
}

export interface StepUsageRecord {
  jiraKey: string;
  run: number;
  project: string;
  stepNumber: number;
  step: string;
  role: ReportRole;
  model: string;
  provider: string;
  tier: string | null;
  effort: string | null;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  tokensMeasured: boolean;
  costMicros: number;
  usageSource: 'budget-reservation' | 'implementation-fallback' | 'none';
}

export interface SkillInvocationSummary {
  skillName: string;
  invocationCount: number;
  runCount: number;
  byProject: Record<string, number>;
  byRole: Record<string, number>;
  byStep: Record<string, number>;
}

export interface RunReconciliation {
  reconciled: boolean;
  discrepancies: string[];
  trace: {
    leadEventsRaw: number;
    leadEventsDeduplicated: number;
    budgetReservationsSettled: number;
    routingSessions: number;
    humanDecisionIntervalsDeduplicated: number;
    verificationRoundsDeduplicated: number;
    reviewRoundsDeduplicated: number;
    memoryProposalsDeduplicated: number;
    skillInvocationsDeduplicated: number;
    usageFallbackSteps: number[];
    unmeasuredTokenSteps: number[];
  };
}

export interface RunReport {
  jiraKey: string;
  run: number;
  project: string;
  workflowId: string;
  executionId: string;
  taskStatistics: TaskStatisticsRow;
  prReport: PrReport;
  stepUsage: StepUsageRecord[];
  skillInvocations: SkillInvocationSummary[];
  reconciliation: RunReconciliation;
}

export interface TaskReport {
  jiraKey: string;
  project: string;
  reopened: boolean;
  runCount: number;
  latestOutcome: ReportOutcome;
  runs: RunReport[];
  totals: {
    durationMs: number;
    tokens: TokenTotals;
    costMicros: number;
    ciRuns: number;
    ciFailures: number;
    reviewRounds: number;
    humanInterventions: number;
    memoryProposals: number;
  };
  skillInvocations: SkillInvocationSummary[];
  reconciliation: {
    reconciled: boolean;
    discrepancies: string[];
    runNumbers: number[];
  };
}

export interface GroupingBucket {
  key: string;
  runCount: number;
  stepCount: number;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costMicros: number;
}

export interface CrossProjectReport {
  filters: {
    project: string | null;
    jiraKey: string | null;
    outcome: ReportOutcome | null;
  };
  totals: {
    runCount: number;
    taskCount: number;
    reopenedTaskCount: number;
    durationMs: number;
    tokens: TokenTotals;
    costMicros: number;
    ciRuns: number;
    ciFailures: number;
    reviewRounds: number;
    humanInterventions: number;
    memoryProposals: number;
  };
  taskStatistics: TaskStatisticsRow[];
  prReports: PrReport[];
  groupings: {
    byProject: GroupingBucket[];
    byRole: GroupingBucket[];
    byStep: GroupingBucket[];
    byModel: GroupingBucket[];
    byProvider: GroupingBucket[];
  };
  skillInvocations: SkillInvocationSummary[];
  reconciliation: {
    reconciled: boolean;
    discrepancies: string[];
  };
}

export function projectKeyFromJiraKey(jiraKey: string): string {
  const dash = jiraKey.indexOf('-');
  return dash > 0 ? jiraKey.slice(0, dash) : jiraKey;
}

function defaultRoleForStep(step: string): ReportRole {
  switch (step) {
    case 'plan':
      return 'planner';
    case 'implement':
    case 'verify':
      return 'implementer';
    case 'independent-review':
      return 'reviewer';
    case 'post-merge':
      return 'retro';
    default:
      return 'orchestrator';
  }
}

function stepNameForNumber(stepNumber: number): string {
  return (steps as readonly string[])[stepNumber - 1] ?? `step-${stepNumber}`;
}

function safeMs(iso: string | null | undefined): number {
  if (!iso) return Number.NaN;
  return Date.parse(iso);
}

function nonNegativeInt(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.trunc(value);
}

function deduplicateLeadEvents(events: readonly LeadEventEvidence[]): LeadEventEvidence[] {
  const seen = new Map<string, LeadEventEvidence>();
  for (const event of events) {
    const key = `${event.stepNumber}|${event.outcome === 'started' ? 'started' : 'terminal'}`;
    if (!seen.has(key)) {
      seen.set(key, event);
    }
  }
  return [...seen.values()].sort((a, b) => {
    if (a.stepNumber !== b.stepNumber) return a.stepNumber - b.stepNumber;
    if (a.outcome === 'started' && b.outcome !== 'started') return -1;
    if (a.outcome !== 'started' && b.outcome === 'started') return 1;
    return safeMs(a.occurredAt) - safeMs(b.occurredAt);
  });
}

function aggregateSkills(
  invocations: readonly SkillInvocationEvidence[],
): { summaries: SkillInvocationSummary[]; deduplicatedCount: number } {
  const seen = new Map<string, SkillInvocationEvidence>();
  for (const item of invocations) {
    if (!seen.has(item.idempotencyKey)) {
      seen.set(item.idempotencyKey, item);
    }
  }
  const bySkill = new Map<
    string,
    {
      invocationCount: number;
      runs: Set<string>;
      byProject: Record<string, number>;
      byRole: Record<string, number>;
      byStep: Record<string, number>;
    }
  >();

  for (const item of seen.values()) {
    let entry = bySkill.get(item.skillName);
    if (!entry) {
      entry = {
        invocationCount: 0,
        runs: new Set<string>(),
        byProject: {},
        byRole: {},
        byStep: {},
      };
      bySkill.set(item.skillName, entry);
    }
    entry.invocationCount += 1;
    entry.runs.add(`${item.jiraKey}#${item.run}`);
    entry.byProject[item.projectKey] = (entry.byProject[item.projectKey] ?? 0) + 1;
    entry.byRole[item.role] = (entry.byRole[item.role] ?? 0) + 1;
    entry.byStep[item.step] = (entry.byStep[item.step] ?? 0) + 1;
  }

  const summaries: SkillInvocationSummary[] = [...bySkill.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([skillName, data]) => ({
      skillName,
      invocationCount: data.invocationCount,
      runCount: data.runs.size,
      byProject: data.byProject,
      byRole: data.byRole,
      byStep: data.byStep,
    }));

  return { summaries, deduplicatedCount: seen.size };
}

function determineOutcome(
  evidence: RunEvidenceInput,
  dedupLeadEvents: readonly LeadEventEvidence[],
  humanRejections: readonly HumanRejectionEntry[],
): { outcome: ReportOutcome; failureCategory: FailureCategory } {
  if (evidence.postMerge?.mergeEvent?.mergedAt && evidence.postMerge.metrics?.outcome !== 'failed') {
    return { outcome: 'merged', failureCategory: null };
  }
  if (evidence.cancellation) {
    return { outcome: 'cancelled', failureCategory: 'cancelled' };
  }
  const terminalEvents = dedupLeadEvents.filter((e) => e.outcome !== 'started');
  if (terminalEvents.some((e) => e.outcome === 'cancelled')) {
    return { outcome: 'cancelled', failureCategory: 'cancelled' };
  }
  const rejectedEvent = terminalEvents.find((e) => e.outcome === 'rejected');
  if (
    rejectedEvent
    || (dedupLeadEvents.length === 0 && humanRejections.length > 0 && evidence.prApproval?.status !== 'approved')
  ) {
    return { outcome: 'rejected', failureCategory: 'human-rejection' };
  }
  const failedEvent = terminalEvents.find((e) => e.outcome === 'failed');
  const failed = Boolean(
    failedEvent
    || evidence.verification?.status === 'blocked'
    || evidence.verification?.status === 'failed'
    || evidence.independentReview?.status === 'blocked'
    || evidence.independentReview?.status === 'failed'
    || evidence.implementation?.status === 'failed'
    || evidence.postMerge?.metrics?.outcome === 'failed',
  );
  if (failed) {
    const detailText = `${failedEvent?.detail ?? ''}`.toLowerCase();
    if (detailText.includes('budget') || evidence.budgetDecisions.some((d) => d.action === 'refuse-increase')) {
      return { outcome: 'failed', failureCategory: 'budget' };
    }
    if (detailText.includes('rate limit') || detailText.includes('transient') || detailText.includes('timeout') || detailText.includes('network')) {
      return { outcome: 'failed', failureCategory: 'transient' };
    }
    if (detailText.includes('permission') || detailText.includes('unauthorized') || detailText.includes('forbidden')) {
      return { outcome: 'failed', failureCategory: 'permanent' };
    }
    return { outcome: 'failed', failureCategory: 'deterministic' };
  }
  if (terminalEvents.some((e) => e.step === 'close' && e.outcome === 'succeeded')) {
    return { outcome: 'merged', failureCategory: null };
  }
  return { outcome: 'in-progress', failureCategory: null };
}

export function buildRunReport(evidence: RunEvidenceInput): RunReport {
  const project = projectKeyFromJiraKey(evidence.jiraKey);
  const dedupLead = deduplicateLeadEvents(evidence.leadEvents);

  // 1. Build timePerStep
  const byStepNum = new Map<number, { started?: LeadEventEvidence; terminal?: LeadEventEvidence }>();
  for (const event of dedupLead) {
    const entry = byStepNum.get(event.stepNumber) ?? {};
    if (event.outcome === 'started') entry.started = event;
    else entry.terminal = event;
    byStepNum.set(event.stepNumber, entry);
  }

  const timePerStep: StepTimingEntry[] = [...byStepNum.entries()]
    .sort(([a], [b]) => a - b)
    .map(([stepNumber, pair]) => {
      const startedAt = pair.started?.occurredAt ?? null;
      const endedAt = pair.terminal?.occurredAt ?? null;
      let durationMs = 0;
      if (pair.terminal?.durationMs !== null && pair.terminal?.durationMs !== undefined) {
        durationMs = nonNegativeInt(pair.terminal.durationMs);
      } else if (startedAt && endedAt) {
        const diff = safeMs(endedAt) - safeMs(startedAt);
        durationMs = Number.isFinite(diff) && diff >= 0 ? diff : 0;
      }
      return {
        stepNumber,
        step: pair.terminal?.step ?? pair.started?.step ?? stepNameForNumber(stepNumber),
        startedAt,
        endedAt,
        durationMs,
        outcome: pair.terminal?.outcome ?? 'in-progress',
        detail: pair.terminal?.detail ?? pair.started?.detail ?? '',
      };
    });

  // 2. Triage metadata
  const baseTriage = evidence.triageDecisions.find((d) => d.decisionPoint === 'triage')?.outcome;
  const reassessment = evidence.triageDecisions.find((d) => d.decisionPoint === 'execution-mode-reassessment')?.outcome;
  const workType = baseTriage?.workType ?? null;
  const risk = baseTriage?.risk?.isRisky === true;
  const riskLabel = baseTriage?.risk?.label ?? null;
  const mode = reassessment?.executionMode?.mode ?? baseTriage?.executionMode?.mode ?? null;
  const triageTier = baseTriage?.routing?.tier ?? null;
  const triageModel = baseTriage?.routing?.model ?? null;
  const triageProvider = baseTriage?.routing?.provider ?? null;
  const triageEffort = baseTriage?.routing?.effort ?? null;

  // 3. Human wait intervals and human rejections — deduplicated by (gate, revision, decisionRound)
  const decisionRequestMap = new Map<string, string>();
  for (const req of evidence.humanDecisionRequests) {
    const key = `${req.gate}|${req.revision}|${req.decisionRound}`;
    if (!decisionRequestMap.has(key)) decisionRequestMap.set(key, req.requestedAt);
  }
  const decisionOutcomeMap = new Map<string, HumanDecisionEvidence>();
  for (const dec of evidence.humanDecisions) {
    const key = `${dec.gate}|${dec.revision}|${dec.decisionRound}`;
    if (!decisionOutcomeMap.has(key)) decisionOutcomeMap.set(key, dec);
  }
  // Fill from prApproval.rounds ONLY when that (gate, revision, round) key is not already present
  for (const round of evidence.prApproval?.rounds ?? []) {
    const key = `pr-approval|${round.revision}|${round.round}`;
    if (!decisionRequestMap.has(key) && round.requestedAt) {
      decisionRequestMap.set(key, round.requestedAt);
    }
    if (!decisionOutcomeMap.has(key) && round.decision?.decidedAt && round.decision?.action) {
      decisionOutcomeMap.set(key, {
        gate: 'pr-approval',
        revision: round.revision,
        decisionRound: round.round,
        actor: round.decision.actor ?? 'supervisor',
        action: round.decision.action,
        reason: round.decision.reason ?? null,
        decidedAt: round.decision.decidedAt,
      });
    }
  }

  let humanWaitingTimeMs = 0;
  let humanDecisionIntervalsDeduplicated = 0;
  for (const [key, requestedAt] of decisionRequestMap.entries()) {
    const decided = decisionOutcomeMap.get(key);
    if (!decided) continue;
    const reqMs = safeMs(requestedAt);
    const decMs = safeMs(decided.decidedAt);
    if (Number.isFinite(reqMs) && Number.isFinite(decMs) && decMs >= reqMs) {
      humanWaitingTimeMs += decMs - reqMs;
      humanDecisionIntervalsDeduplicated += 1;
    }
  }

  const humanRejections: HumanRejectionEntry[] = [...decisionOutcomeMap.values()]
    .filter((d) => d.action === 'reject')
    .sort((a, b) => safeMs(a.decidedAt) - safeMs(b.decidedAt))
    .map((d) => ({
      gate: d.gate,
      revision: d.revision,
      decisionRound: d.decisionRound,
      actor: d.actor,
      reason: d.reason,
      decidedAt: d.decidedAt,
    }));

  // 4. Verification (CI) rounds — deduplicated by round number
  const verificationRoundsMap = new Map<number, VerificationEvidence['rounds'][number]>();
  for (const round of evidence.verification?.rounds ?? []) {
    if (!verificationRoundsMap.has(round.round)) {
      verificationRoundsMap.set(round.round, round);
    }
  }
  const verificationRounds = [...verificationRoundsMap.values()].sort((a, b) => a.round - b.round);
  const ciRuns = verificationRounds.length || (evidence.verification?.currentRound ?? 0);
  const ciFailures = verificationRounds.filter(
    (r) => r.assessment?.status === 'failed' || (r.assessment?.failures?.length ?? 0) > 0,
  ).length;
  const round1Ci = verificationRounds.find((r) => r.round === 1);
  const ciPassedFirstTime = round1Ci
    ? round1Ci.assessment?.status === 'passed' && (round1Ci.assessment?.failures?.length ?? 0) === 0
    : null;
  const ciCorrectionRounds = Math.min(ciFailures, Math.max(0, ciRuns - 1));

  // 5. Independent review rounds & findings — include preserved/superseded cycles while deduplicating retries
  const reviewRoundsMap = new Map<string, IndependentReviewEvidence['rounds'][number]>();
  const rawReviewRounds = evidence.independentReview?.rounds ?? [];
  for (let i = 0; i < rawReviewRounds.length; i += 1) {
    const round = rawReviewRounds[i];
    const headKey = round.review?.reviewedHeadSha ?? round.correction?.headSha ?? `idx-${i}`;
    const key = `${round.superseded ? 'superseded' : 'active'}|${round.round}|${headKey}`;
    if (!reviewRoundsMap.has(key)) {
      reviewRoundsMap.set(key, round);
    }
  }
  const reviewRoundsList = [...reviewRoundsMap.values()];
  const reviewRounds = reviewRoundsList.length || (evidence.independentReview?.currentRound ?? 0);
  const reviewerFindingsBySeverity: ReviewerFindingsBySeverity = {
    critical: 0,
    major: 0,
    minor: 0,
    note: 0,
    total: 0,
  };
  let reviewCorrectionRounds = 0;
  for (const round of reviewRoundsList) {
    if (round.correction && round.correction.status === 'corrected') {
      reviewCorrectionRounds += 1;
    }
    for (const finding of round.review?.findings ?? []) {
      const sev = finding.severity;
      if (sev === 'critical' || sev === 'major' || sev === 'minor' || sev === 'note') {
        reviewerFindingsBySeverity[sev] += 1;
        reviewerFindingsBySeverity.total += 1;
      }
    }
  }

  const humanRejectionRounds = humanRejections.filter((r) => r.gate === 'pr-approval').length;
  const rework = {
    totalRounds: ciCorrectionRounds + reviewCorrectionRounds + humanRejectionRounds,
    ciCorrectionRounds,
    reviewCorrectionRounds,
    humanRejectionRounds,
  };

  // 6. Escalations
  const escalations: EscalationEntry[] = [];
  if (evidence.verification?.supervisorEscalation) {
    escalations.push({
      source: 'verification',
      step: 'verify',
      reason: evidence.verification.supervisorEscalation.reason ?? 'verification-escalated',
      detail: evidence.verification.supervisorEscalation.detail ?? '',
      occurredAt: evidence.verification.supervisorEscalation.surfacedAt ?? null,
    });
  }
  if (evidence.independentReview?.supervisorEscalation) {
    escalations.push({
      source: 'independent-review',
      step: 'independent-review',
      reason: evidence.independentReview.supervisorEscalation.reason ?? 'review-escalated',
      detail: evidence.independentReview.supervisorEscalation.detail ?? '',
      occurredAt: evidence.independentReview.supervisorEscalation.surfacedAt ?? null,
    });
  }
  const seenInterventions = new Set<string>();
  for (const item of evidence.routingInterventions) {
    if (seenInterventions.has(item.interventionId)) continue;
    seenInterventions.add(item.interventionId);
    escalations.push({
      source: 'provider-routing',
      step: stepNameForNumber(item.stepNumber),
      reason: item.reason,
      detail: item.failureContext ?? item.trigger,
      occurredAt: item.createdAt,
    });
  }
  const seenBudgetDecisions = new Set<string>();
  for (const item of evidence.budgetDecisions) {
    if (seenBudgetDecisions.has(item.decisionId)) continue;
    seenBudgetDecisions.add(item.decisionId);
    if (item.action === 'refuse-increase') {
      escalations.push({
        source: 'budget',
        step: item.stepNumber ? stepNameForNumber(item.stepNumber) : 'unknown',
        reason: 'budget-increase-refused',
        detail: item.reason ?? 'Supervisor refused budget increase',
        occurredAt: item.decidedAt,
      });
    }
  }

  // 7. Token usage, cost, and model/effort per step (primary: step_budget_reservations; fallback: implementation.modelUsage for step 5 ONLY if no reservation for step 5)
  const settledReservationsByStep = new Map<number, BudgetReservationEvidence[]>();
  for (const res of evidence.budgetReservations) {
    if (res.status === 'settled' || res.actualCostMicros !== null) {
      const list = settledReservationsByStep.get(res.stepNumber) ?? [];
      list.push(res);
      settledReservationsByStep.set(res.stepNumber, list);
    }
  }

  const routingByStep = new Map<number, RoutingSessionEvidence[]>();
  for (const sess of evidence.routingSessions) {
    const list = routingByStep.get(sess.stepNumber) ?? [];
    list.push(sess);
    routingByStep.set(sess.stepNumber, list);
  }

  const modelEffortMap = new Map<string, ModelEffortStepEntry>();
  for (const sess of evidence.routingSessions) {
    const step = stepNameForNumber(sess.stepNumber);
    const key = `${sess.stepNumber}|${sess.role}|${sess.provider}|${sess.model}|${sess.tier}|${sess.effort}`;
    const existing = modelEffortMap.get(key);
    if (existing) {
      existing.attempts += 1;
    } else {
      modelEffortMap.set(key, {
        stepNumber: sess.stepNumber,
        step,
        role: sess.role,
        provider: sess.provider,
        model: sess.model,
        tier: sess.tier,
        effort: sess.effort,
        attempts: 1,
      });
    }
  }
  const modelEffortPerStep = [...modelEffortMap.values()].sort((a, b) => a.stepNumber - b.stepNumber);

  // Build canonical stepUsage records covering every step that has either timing, budget usage, or routing session
  const allStepNumbers = new Set<number>([
    ...timePerStep.map((s) => s.stepNumber),
    ...settledReservationsByStep.keys(),
    ...routingByStep.keys(),
  ]);
  const implUsage = evidence.implementation?.modelUsage;
  const implHasTokens = Boolean(implUsage && (implUsage.inputTokens !== null && implUsage.inputTokens !== undefined || implUsage.outputTokens !== null && implUsage.outputTokens !== undefined));
  const hasImplFallback =
    !settledReservationsByStep.has(5)
    && Boolean(implUsage && (nonNegativeInt(implUsage.inputTokens) > 0 || nonNegativeInt(implUsage.outputTokens) > 0 || nonNegativeInt(implUsage.costMicros) > 0));
  if (hasImplFallback) allStepNumbers.add(5);

  const timingByStep = new Map<number, StepTimingEntry>(timePerStep.map((s) => [s.stepNumber, s]));
  const usageFallbackSteps: number[] = [];
  const unmeasuredTokenSteps: number[] = [];

  const stepUsage: StepUsageRecord[] = [...allStepNumbers]
    .sort((a, b) => a - b)
    .map((stepNumber) => {
      const timing = timingByStep.get(stepNumber);
      const reservations = settledReservationsByStep.get(stepNumber) ?? [];
      const step = timing?.step ?? reservations[0]?.step ?? stepNameForNumber(stepNumber);
      const sessions = routingByStep.get(stepNumber) ?? [];
      const primarySession: RoutingSessionEvidence | null = sessions.length > 0 ? sessions[0] : null;
      const latestReservationModel = [...reservations].reverse().find((r) => r.model)?.model ?? null;
      const latestReservationProvider = [...reservations].reverse().find((r) => r.provider)?.provider ?? null;

      const role: ReportRole = primarySession?.role ?? defaultRoleForStep(step);
      const isOrchestrator = role === 'orchestrator';
      let inputTokens = 0;
      let outputTokens = 0;
      let tokensMeasured = false;
      let costMicros = 0;
      let usageSource: StepUsageRecord['usageSource'] = 'none';
      let model = primarySession?.model ?? latestReservationModel ?? (isOrchestrator ? 'none' : triageModel ?? 'unknown');
      let provider = primarySession?.provider ?? latestReservationProvider ?? (isOrchestrator ? 'none' : triageProvider ?? 'unknown');

      if (reservations.length > 0) {
        costMicros = reservations.reduce((sum, r) => sum + nonNegativeInt(r.actualCostMicros), 0);
        usageSource = 'budget-reservation';
        const measured = reservations.filter((r) => r.inputTokens !== null || r.outputTokens !== null);
        if (measured.length > 0) {
          inputTokens = measured.reduce((sum, r) => sum + nonNegativeInt(r.inputTokens), 0);
          outputTokens = measured.reduce((sum, r) => sum + nonNegativeInt(r.outputTokens), 0);
          tokensMeasured = true;
        } else if (stepNumber === 5 && implHasTokens && implUsage) {
          inputTokens = nonNegativeInt(implUsage.inputTokens);
          outputTokens = nonNegativeInt(implUsage.outputTokens);
          tokensMeasured = true;
          usageFallbackSteps.push(5);
        } else {
          unmeasuredTokenSteps.push(stepNumber);
        }
        if (latestReservationModel) model = latestReservationModel;
        if (latestReservationProvider) provider = latestReservationProvider;
      } else if (stepNumber === 5 && hasImplFallback && implUsage) {
        inputTokens = nonNegativeInt(implUsage.inputTokens);
        outputTokens = nonNegativeInt(implUsage.outputTokens);
        tokensMeasured = implHasTokens;
        if (!tokensMeasured) unmeasuredTokenSteps.push(stepNumber);
        costMicros = nonNegativeInt(implUsage.costMicros);
        usageSource = 'implementation-fallback';
        usageFallbackSteps.push(5);
        if (implUsage.model) model = implUsage.model;
        if (implUsage.provider) provider = implUsage.provider;
      }

      return {
        jiraKey: evidence.jiraKey,
        run: evidence.run,
        project,
        stepNumber,
        step,
        role,
        model,
        provider,
        tier: primarySession?.tier ?? (isOrchestrator ? null : triageTier),
        effort: primarySession?.effort ?? (isOrchestrator ? null : triageEffort),
        durationMs: timing?.durationMs ?? 0,
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
        tokensMeasured,
        costMicros,
        usageSource,
      };
    });

  const tokens: TokenTotals = stepUsage.reduce(
    (acc, s) => ({
      inputTokens: acc.inputTokens + s.inputTokens,
      outputTokens: acc.outputTokens + s.outputTokens,
      totalTokens: acc.totalTokens + s.totalTokens,
    }),
    { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
  );
  const costMicros = stepUsage.reduce((acc, s) => acc + s.costMicros, 0);

  // 8. Start, end, duration, lead time, agent working time
  const allTimestamps = dedupLead.map((e) => e.occurredAt).filter((ts) => Number.isFinite(safeMs(ts))).sort();
  const intakeStart = dedupLead.find((e) => e.step === 'intake' && e.outcome === 'started')?.occurredAt ?? allTimestamps[0] ?? null;
  const { outcome, failureCategory } = determineOutcome(evidence, dedupLead, humanRejections);
  const terminalEnd = outcome !== 'in-progress'
    ? (allTimestamps[allTimestamps.length - 1] ?? evidence.postMerge?.mergeEvent?.mergedAt ?? evidence.cancellation?.requestedAt ?? null)
    : null;

  const stepDurationSum = timePerStep.reduce((acc, s) => acc + s.durationMs, 0);
  let completionTimeMs: number | null = null;
  if (intakeStart && terminalEnd) {
    const diff = safeMs(terminalEnd) - safeMs(intakeStart);
    completionTimeMs = Number.isFinite(diff) && diff >= 0 ? diff : stepDurationSum;
  }
  const durationMs = completionTimeMs ?? stepDurationSum;
  const agentWorkingTimeMs = Math.max(0, durationMs - humanWaitingTimeMs);

  let leadTimeMs: number | null = null;
  const mergedAt = evidence.postMerge?.mergeEvent?.mergedAt ?? null;
  if (mergedAt) {
    const readyOrigin = evidence.readyAt ?? intakeStart;
    if (readyOrigin) {
      const diff = safeMs(mergedAt) - safeMs(readyOrigin);
      leadTimeMs = Number.isFinite(diff) && diff >= 0 ? diff : null;
    }
  }

  // 9. Pull request & diff stats
  const prFromPostMerge = evidence.postMerge?.mergeEvent?.pullRequest;
  const prFromImpl = evidence.implementation?.pullRequest;
  const prFromApproval = evidence.prApproval?.pullRequest;
  const prNumber = prFromPostMerge?.number ?? prFromImpl?.number ?? prFromApproval?.number ?? null;
  const pullRequest = prNumber !== null
    ? {
        number: prNumber,
        url: prFromPostMerge?.url ?? prFromImpl?.url ?? prFromApproval?.url ?? '',
        title: prFromPostMerge?.title ?? prFromImpl?.title ?? prFromApproval?.title ?? '',
        branch: prFromPostMerge?.branch ?? prFromImpl?.branch ?? prFromApproval?.branch ?? '',
        headSha: prFromPostMerge?.headSha ?? prFromImpl?.headSha ?? prFromApproval?.headSha ?? null,
        repository: evidence.postMerge?.mergeEvent?.repository ?? prFromImpl?.repository ?? null,
        mergedAt,
        mergeCommitSha: evidence.postMerge?.mergeEvent?.mergeCommitSha ?? null,
      }
    : null;

  const changedFiles = [
    ...new Set([
      ...(evidence.postMerge?.metrics?.changedFiles ?? []),
      ...(prFromImpl?.changedFiles ?? []),
    ]),
  ].sort();

  const rawLinesAdded = evidence.postMerge?.metrics?.linesAdded ?? prFromImpl?.linesAdded ?? prFromImpl?.additions;
  const rawLinesDeleted = evidence.postMerge?.metrics?.linesDeleted ?? prFromImpl?.linesDeleted ?? prFromImpl?.deletions;
  const linesAdded = typeof rawLinesAdded === 'number' && Number.isFinite(rawLinesAdded) && rawLinesAdded >= 0
    ? Math.trunc(rawLinesAdded)
    : null;
  const linesDeleted = typeof rawLinesDeleted === 'number' && Number.isFinite(rawLinesDeleted) && rawLinesDeleted >= 0
    ? Math.trunc(rawLinesDeleted)
    : null;
  const linesTotal = linesAdded !== null || linesDeleted !== null
    ? (linesAdded ?? 0) + (linesDeleted ?? 0)
    : null;

  // 10. Memory proposals (deduplicated by fingerprint) & skill invocations (deduplicated by idempotencyKey, NO tokens)
  const uniqueMemoryFingerprints = new Set(evidence.memoryProposals.map((p) => p.proposalFingerprint));
  const { summaries: skillInvocations, deduplicatedCount: skillInvocationsDeduplicated } = aggregateSkills(
    evidence.skillInvocations,
  );

  const humanInterventions =
    decisionOutcomeMap.size
    + seenBudgetDecisions.size
    + seenInterventions.size
    + (evidence.cancellation ? 1 : 0);

  const taskStatistics: TaskStatisticsRow = {
    jiraKey: evidence.jiraKey,
    run: evidence.run,
    project,
    type: workType,
    risk,
    riskLabel,
    mode,
    tier: triageTier ?? evidence.routingSessions[0]?.tier ?? null,
    model: triageModel ?? evidence.routingSessions[0]?.model ?? null,
    effort: triageEffort ?? evidence.routingSessions[0]?.effort ?? null,
    start: intakeStart,
    end: terminalEnd,
    durationMs,
    tokens,
    costMicros,
    retries: rework.totalRounds,
    reviewRounds,
    ciPassedFirstTime,
    humanInterventions,
    outcome,
    failureCategory,
    memoryProposals: uniqueMemoryFingerprints.size,
  };

  const prReport: PrReport = {
    jiraKey: evidence.jiraKey,
    run: evidence.run,
    project,
    pullRequest,
    completionTimeMs,
    timePerStep,
    leadTimeMs,
    agentWorkingTimeMs,
    humanWaitingTimeMs,
    reviewRounds,
    ciRuns,
    ciFailures,
    rework,
    tokens,
    costMicros,
    modelEffortPerStep,
    filesChanged: changedFiles.length,
    changedFiles,
    linesChanged: {
      added: linesAdded,
      deleted: linesDeleted,
      total: linesTotal,
    },
    reviewerFindingsBySeverity,
    humanRejections,
    escalations,
  };

  const trace: RunReconciliation['trace'] = {
    leadEventsRaw: evidence.leadEvents.length,
    leadEventsDeduplicated: dedupLead.length,
    budgetReservationsSettled: settledReservationsByStep.size,
    routingSessions: evidence.routingSessions.length,
    humanDecisionIntervalsDeduplicated,
    verificationRoundsDeduplicated: verificationRounds.length,
    reviewRoundsDeduplicated: reviewRoundsList.length,
    memoryProposalsDeduplicated: uniqueMemoryFingerprints.size,
    skillInvocationsDeduplicated,
    usageFallbackSteps,
    unmeasuredTokenSteps,
  };

  const preliminaryReport: RunReport = {
    jiraKey: evidence.jiraKey,
    run: evidence.run,
    project,
    workflowId: evidence.workflowId,
    executionId: evidence.executionId,
    taskStatistics,
    prReport,
    stepUsage,
    skillInvocations,
    reconciliation: {
      reconciled: true,
      discrepancies: [],
      trace,
    },
  };

  preliminaryReport.reconciliation = reconcileRunReport(preliminaryReport, evidence, trace);
  return preliminaryReport;
}

export function reconcileRunReport(
  report: RunReport,
  evidence: RunEvidenceInput,
  existingTrace?: RunReconciliation['trace'],
): RunReconciliation {
  const discrepancies: string[] = [];

  const stepInput = report.stepUsage.reduce((acc, s) => acc + s.inputTokens, 0);
  const stepOutput = report.stepUsage.reduce((acc, s) => acc + s.outputTokens, 0);
  const stepCost = report.stepUsage.reduce((acc, s) => acc + s.costMicros, 0);

  if (stepInput !== report.taskStatistics.tokens.inputTokens || stepOutput !== report.taskStatistics.tokens.outputTokens) {
    discrepancies.push('Task statistics tokens do not match sum of deduplicated step usage.');
  }
  if (stepInput !== report.prReport.tokens.inputTokens || stepOutput !== report.prReport.tokens.outputTokens) {
    discrepancies.push('PR report tokens do not match sum of deduplicated step usage.');
  }
  if (stepCost !== report.taskStatistics.costMicros || stepCost !== report.prReport.costMicros) {
    discrepancies.push('Cost totals do not match sum of deduplicated step usage.');
  }

  // Verify no double counting between settled step_budget_reservations and implementation.modelUsage
  const step5Reservation = evidence.budgetReservations.find(
    (r) => r.stepNumber === 5 && (r.status === 'settled' || r.actualCostMicros !== null),
  );
  const step5Usage = report.stepUsage.find((s) => s.stepNumber === 5);
  if (step5Reservation && step5Usage && step5Usage.usageSource !== 'budget-reservation') {
    discrepancies.push('Step 5 used fallback modelUsage despite settled budget reservation.');
  }

  // Verify reviewer findings total matches sum of severities
  const f = report.prReport.reviewerFindingsBySeverity;
  if (f.critical + f.major + f.minor + f.note !== f.total) {
    discrepancies.push('Reviewer findings severity counts do not sum to total.');
  }

  // Verify skill invocations carry no token or cost attribution
  for (const skill of report.skillInvocations) {
    const raw = skill as unknown as Record<string, unknown>;
    if ('inputTokens' in raw || 'outputTokens' in raw || 'totalTokens' in raw || 'costMicros' in raw) {
      discrepancies.push(`Skill ${skill.skillName} improperly carries token or cost fields.`);
    }
  }

  const trace = existingTrace ?? report.reconciliation.trace;
  return {
    reconciled: discrepancies.length === 0,
    discrepancies,
    trace,
  };
}

function mergeSkillSummaries(reports: readonly RunReport[]): SkillInvocationSummary[] {
  const bySkill = new Map<
    string,
    {
      invocationCount: number;
      runCount: number;
      byProject: Record<string, number>;
      byRole: Record<string, number>;
      byStep: Record<string, number>;
    }
  >();

  for (const report of reports) {
    for (const s of report.skillInvocations) {
      let entry = bySkill.get(s.skillName);
      if (!entry) {
        entry = {
          invocationCount: 0,
          runCount: 0,
          byProject: {},
          byRole: {},
          byStep: {},
        };
        bySkill.set(s.skillName, entry);
      }
      entry.invocationCount += s.invocationCount;
      entry.runCount += s.runCount;
      for (const [k, v] of Object.entries(s.byProject)) entry.byProject[k] = (entry.byProject[k] ?? 0) + v;
      for (const [k, v] of Object.entries(s.byRole)) entry.byRole[k] = (entry.byRole[k] ?? 0) + v;
      for (const [k, v] of Object.entries(s.byStep)) entry.byStep[k] = (entry.byStep[k] ?? 0) + v;
    }
  }

  return [...bySkill.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([skillName, data]) => ({
      skillName,
      invocationCount: data.invocationCount,
      runCount: data.runCount,
      byProject: data.byProject,
      byRole: data.byRole,
      byStep: data.byStep,
    }));
}

export function buildTaskReport(runReports: readonly RunReport[]): TaskReport {
  if (runReports.length === 0) {
    throw new Error('buildTaskReport requires at least one RunReport.');
  }
  const jiraKey = runReports[0].jiraKey;
  for (const r of runReports) {
    if (r.jiraKey !== jiraKey) {
      throw new Error(`buildTaskReport received mixed Jira keys: ${jiraKey} and ${r.jiraKey}.`);
    }
  }

  // Deduplicate by run number so duplicate inputs never double count
  const byRun = new Map<number, RunReport>();
  for (const r of runReports) {
    if (!byRun.has(r.run)) byRun.set(r.run, r);
  }
  const sorted = [...byRun.values()].sort((a, b) => a.run - b.run);

  const totals = sorted.reduce(
    (acc, r) => ({
      durationMs: acc.durationMs + r.taskStatistics.durationMs,
      tokens: {
        inputTokens: acc.tokens.inputTokens + r.taskStatistics.tokens.inputTokens,
        outputTokens: acc.tokens.outputTokens + r.taskStatistics.tokens.outputTokens,
        totalTokens: acc.tokens.totalTokens + r.taskStatistics.tokens.totalTokens,
      },
      costMicros: acc.costMicros + r.taskStatistics.costMicros,
      ciRuns: acc.ciRuns + r.prReport.ciRuns,
      ciFailures: acc.ciFailures + r.prReport.ciFailures,
      reviewRounds: acc.reviewRounds + r.taskStatistics.reviewRounds,
      humanInterventions: acc.humanInterventions + r.taskStatistics.humanInterventions,
      memoryProposals: acc.memoryProposals + r.taskStatistics.memoryProposals,
    }),
    {
      durationMs: 0,
      tokens: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      costMicros: 0,
      ciRuns: 0,
      ciFailures: 0,
      reviewRounds: 0,
      humanInterventions: 0,
      memoryProposals: 0,
    },
  );

  const discrepancies: string[] = [];
  for (const r of sorted) {
    if (!r.reconciliation.reconciled) {
      discrepancies.push(`Run ${r.run} failed reconciliation: ${r.reconciliation.discrepancies.join('; ')}`);
    }
  }

  return {
    jiraKey,
    project: sorted[0].project,
    reopened: sorted.length > 1,
    runCount: sorted.length,
    latestOutcome: sorted[sorted.length - 1].taskStatistics.outcome,
    runs: sorted,
    totals,
    skillInvocations: mergeSkillSummaries(sorted),
    reconciliation: {
      reconciled: discrepancies.length === 0,
      discrepancies,
      runNumbers: sorted.map((r) => r.run),
    },
  };
}

function groupStepUsage(
  records: readonly StepUsageRecord[],
  keyFn: (record: StepUsageRecord) => string,
): GroupingBucket[] {
  const buckets = new Map<
    string,
    {
      runs: Set<string>;
      stepCount: number;
      durationMs: number;
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      costMicros: number;
    }
  >();

  for (const rec of records) {
    const key = keyFn(rec);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        runs: new Set<string>(),
        stepCount: 0,
        durationMs: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costMicros: 0,
      };
      buckets.set(key, bucket);
    }
    bucket.runs.add(`${rec.jiraKey}#${rec.run}`);
    bucket.stepCount += 1;
    bucket.durationMs += rec.durationMs;
    bucket.inputTokens += rec.inputTokens;
    bucket.outputTokens += rec.outputTokens;
    bucket.totalTokens += rec.totalTokens;
    bucket.costMicros += rec.costMicros;
  }

  return [...buckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, b]) => ({
      key,
      runCount: b.runs.size,
      stepCount: b.stepCount,
      durationMs: b.durationMs,
      inputTokens: b.inputTokens,
      outputTokens: b.outputTokens,
      totalTokens: b.totalTokens,
      costMicros: b.costMicros,
    }));
}

export function buildCrossProjectReport(
  runReports: readonly RunReport[],
  filters: {
    project?: string | null;
    jiraKey?: string | null;
    outcome?: ReportOutcome | null;
  } = {},
): CrossProjectReport {
  // Deduplicate by (jiraKey, run)
  const uniqueMap = new Map<string, RunReport>();
  for (const r of runReports) {
    const key = `${r.jiraKey}#${r.run}`;
    if (!uniqueMap.has(key)) uniqueMap.set(key, r);
  }

  const filtered = [...uniqueMap.values()]
    .filter((r) => (!filters.project || r.project === filters.project))
    .filter((r) => (!filters.jiraKey || r.jiraKey === filters.jiraKey))
    .filter((r) => (!filters.outcome || r.taskStatistics.outcome === filters.outcome))
    .sort((a, b) => a.jiraKey.localeCompare(b.jiraKey) || a.run - b.run);

  const allSteps = filtered.flatMap((r) => r.stepUsage);
  const runsByTask = new Map<string, number>();
  for (const r of filtered) {
    runsByTask.set(r.jiraKey, (runsByTask.get(r.jiraKey) ?? 0) + 1);
  }
  const reopenedTaskCount = [...runsByTask.values()].filter((count) => count > 1).length;

  const stepDurationTotal = allSteps.reduce((acc, s) => acc + s.durationMs, 0);
  const totals = filtered.reduce(
    (acc, r) => ({
      runCount: acc.runCount + 1,
      taskCount: runsByTask.size,
      reopenedTaskCount,
      durationMs: stepDurationTotal,
      tokens: {
        inputTokens: acc.tokens.inputTokens + r.taskStatistics.tokens.inputTokens,
        outputTokens: acc.tokens.outputTokens + r.taskStatistics.tokens.outputTokens,
        totalTokens: acc.tokens.totalTokens + r.taskStatistics.tokens.totalTokens,
      },
      costMicros: acc.costMicros + r.taskStatistics.costMicros,
      ciRuns: acc.ciRuns + r.prReport.ciRuns,
      ciFailures: acc.ciFailures + r.prReport.ciFailures,
      reviewRounds: acc.reviewRounds + r.taskStatistics.reviewRounds,
      humanInterventions: acc.humanInterventions + r.taskStatistics.humanInterventions,
      memoryProposals: acc.memoryProposals + r.taskStatistics.memoryProposals,
    }),
    {
      runCount: 0,
      taskCount: runsByTask.size,
      reopenedTaskCount,
      durationMs: stepDurationTotal,
      tokens: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      costMicros: 0,
      ciRuns: 0,
      ciFailures: 0,
      reviewRounds: 0,
      humanInterventions: 0,
      memoryProposals: 0,
    },
  );

  const groupings = {
    byProject: groupStepUsage(allSteps, (s) => s.project),
    byRole: groupStepUsage(allSteps, (s) => s.role),
    byStep: groupStepUsage(allSteps, (s) => s.step),
    byModel: groupStepUsage(allSteps, (s) => s.model),
    byProvider: groupStepUsage(allSteps, (s) => s.provider),
  };

  const skillInvocations = mergeSkillSummaries(filtered);

  const discrepancies: string[] = [];
  for (const r of filtered) {
    if (!r.reconciliation.reconciled) {
      discrepancies.push(`${r.jiraKey} Run ${r.run}: ${r.reconciliation.discrepancies.join('; ')}`);
    }
  }
  for (const [name, buckets] of Object.entries(groupings)) {
    const sumTokens = buckets.reduce((acc, b) => acc + b.totalTokens, 0);
    const sumCost = buckets.reduce((acc, b) => acc + b.costMicros, 0);
    const sumDuration = buckets.reduce((acc, b) => acc + b.durationMs, 0);
    if (sumTokens !== totals.tokens.totalTokens) {
      discrepancies.push(`Grouping ${name} totalTokens (${sumTokens}) != totals (${totals.tokens.totalTokens}).`);
    }
    if (sumCost !== totals.costMicros) {
      discrepancies.push(`Grouping ${name} costMicros (${sumCost}) != totals (${totals.costMicros}).`);
    }
    if (sumDuration !== totals.durationMs) {
      discrepancies.push(`Grouping ${name} durationMs (${sumDuration}) != totals (${totals.durationMs}).`);
    }
  }

  return {
    filters: {
      project: filters.project ?? null,
      jiraKey: filters.jiraKey ?? null,
      outcome: filters.outcome ?? null,
    },
    totals,
    taskStatistics: filtered.map((r) => r.taskStatistics),
    prReports: filtered.map((r) => r.prReport),
    groupings,
    skillInvocations,
    reconciliation: {
      reconciled: discrepancies.length === 0,
      discrepancies,
    },
  };
}

export type { Step };
