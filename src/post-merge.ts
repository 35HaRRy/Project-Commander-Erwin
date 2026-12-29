import type { RunKey } from './contracts';

export interface ConfirmedMergeEvent {
  eventId: string;
  repository: string;
  pullRequest: {
    number: number;
    url: string;
    title: string;
    branch: string;
    headSha: string;
  };
  mergedRevision: string;
  mergeCommitSha: string | null;
  mergedAt: string;
  observedAt: string;
}

export interface PostMergeDeployment {
  required: boolean;
  status: 'skipped' | 'pending' | 'succeeded' | 'failed';
  detail: string;
  url: string | null;
  target?: string | null;
  smokeCheck?: { status: 'passed' | 'failed'; detail: string; url: string | null } | null;
  resolution?: 'rollback-pending' | 'rolled-back' | 'intervention-required';
}

export type DeliveryJiraStatus = 'Done' | 'Blocked' | 'Awaiting Human' | 'Failed';

export function deliveryJiraStatus(deployment: PostMergeDeployment): DeliveryJiraStatus {
  if (!deployment.required) return 'Done';
  if (deployment.status === 'succeeded' && deployment.smokeCheck?.status === 'passed') return 'Done';
  if (deployment.resolution === 'rollback-pending') return 'Awaiting Human';
  if (deployment.resolution === 'rolled-back') return 'Failed';
  return 'Blocked';
}

export interface PostMergeMetrics {
  leadTimeMs: number;
  humanWaitMs: number;
  ciRounds: number;
  ciFailures: number;
  reviewRounds: number;
  changedFiles: string[];
  spendMicros: number;
  outcome: 'merged' | 'failed';
}

export interface DocumentationChangeLink {
  path: string;
  url: string;
}

export interface RetroProposalLink {
  id: string;
  title: string;
  detail: string;
  url: string | null;
}

export interface RunSummaryLinks {
  summaryUrl: string;
}

export interface PostMergeRecord {
  jiraKey: string;
  run: number;
  workflowId: string;
  executionId: string;
  status: 'recording' | 'waiting-deploy' | 'summarized' | 'closing' | 'closed' | 'failed';
  mergeEvent: ConfirmedMergeEvent;
  deployment: PostMergeDeployment;
  metrics: PostMergeMetrics;
  documentationChanges: DocumentationChangeLink[];
  retroProposals: RetroProposalLink[];
  links: RunSummaryLinks;
  summary: string;
  reportSha256: string;
  jiraSync: {
    status: 'pending' | 'in-progress' | 'done' | 'failed';
    attempts: number;
    commentId: string | null;
    transitionedAt: string | null;
    lastError: string | null;
  };
  detail: string;
  createdAt: string;
  updatedAt: string;
}

function validSha(value: string): boolean {
  return /^[0-9a-f]{40}$/i.test(value);
}

function validIso(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

function validateMergeEvent(event: ConfirmedMergeEvent): void {
  if (!event.eventId.trim() || event.eventId.length > 300) throw new Error('A confirmed merge event requires a bounded eventId.');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(event.repository)) throw new Error('A confirmed merge event requires a repository in owner/name form.');
  if (!Number.isInteger(event.pullRequest.number) || event.pullRequest.number < 1) throw new Error('A confirmed merge event requires a positive PR number.');
  if (!validSha(event.pullRequest.headSha) || !validSha(event.mergedRevision)) {
    throw new Error('A confirmed merge event requires full pull-request head and merged revision SHAs.');
  }
  if (event.mergeCommitSha !== null && !validSha(event.mergeCommitSha)) {
    throw new Error('A confirmed merge event merge commit SHA must be a full SHA or null.');
  }
  if (!validIso(event.mergedAt) || !validIso(event.observedAt)) throw new Error('A confirmed merge event requires ISO merge and observation timestamps.');
  if (!event.pullRequest.url.trim() || !event.pullRequest.branch.trim()) throw new Error('A confirmed merge event requires pull-request URL and branch.');
}

function mergeIdentity(event: ConfirmedMergeEvent): string {
  return [
    event.repository,
    event.pullRequest.number,
    event.pullRequest.headSha.toLowerCase(),
    event.mergedRevision.toLowerCase(),
    event.mergedAt,
  ].join('|');
}

export function ingestConfirmedMerge(
  existing: { mergeEvent: ConfirmedMergeEvent } | null,
  event: ConfirmedMergeEvent,
): { status: 'accepted' | 'duplicate'; mergeEvent: ConfirmedMergeEvent } {
  validateMergeEvent(event);
  if (!existing) return { status: 'accepted', mergeEvent: structuredClone(event) };
  const sameMerge = mergeIdentity(existing.mergeEvent) === mergeIdentity(event);
  const bothCommitShas = existing.mergeEvent.mergeCommitSha && event.mergeCommitSha;
  if (sameMerge && (!bothCommitShas
    || existing.mergeEvent.mergeCommitSha!.toLowerCase() === event.mergeCommitSha!.toLowerCase())) {
    return { status: 'duplicate', mergeEvent: structuredClone(existing.mergeEvent) };
  }
  throw new Error(`Run already has a different confirmed merge event ${existing.mergeEvent.eventId}; refusing ${event.eventId}`);
}

export interface TimelineMetricEvent {
  step: string;
  outcome: string;
  occurredAt: string;
}

export interface VerificationMetricRecord {
  currentRound?: number;
  rounds?: {
    assessment?: {
      status?: string;
      failures?: unknown[] | null;
    } | null;
  }[];
}

export interface ReviewMetricRecord {
  currentRound?: number;
  rounds?: unknown[];
}

export interface PrApprovalMetricRecord {
  rounds?: {
    requestedAt?: string | null;
    decision?: { decidedAt?: string | null } | null;
  }[];
}

export interface BudgetMetricReservation {
  actualCostMicros: number | null;
}

export interface HumanWaitMetricRecord {
  requestedAt?: string | null;
  decidedAt?: string | null;
}

export function buildPostMergeMetrics(input: {
  mergeEvent: ConfirmedMergeEvent;
  readyAt?: string | null;
  timeline: TimelineMetricEvent[];
  verification?: VerificationMetricRecord | null;
  independentReview?: ReviewMetricRecord | null;
  prApproval?: PrApprovalMetricRecord | null;
  humanWaits?: HumanWaitMetricRecord[];
  budgetReservations?: BudgetMetricReservation[];
  changedFiles: string[];
  deployment: PostMergeDeployment;
  outcome: 'merged' | 'failed';
}): PostMergeMetrics {
  validateMergeEvent(input.mergeEvent);
  const intakeStart = input.timeline.find((event) => event.step === 'intake' && event.outcome === 'started')?.occurredAt
    ?? input.timeline.map((event) => event.occurredAt).sort()[0];
  const readyMs = input.readyAt ? Date.parse(input.readyAt) : Number.NaN;
  if (input.readyAt && !Number.isFinite(readyMs)) throw new Error('Post-merge metrics require a valid Ready timestamp when one is recorded.');
  const startedMs = input.readyAt ? readyMs : intakeStart ? Date.parse(intakeStart) : Number.NaN;
  const mergedMs = Date.parse(input.mergeEvent.mergedAt);
  if (!Number.isFinite(startedMs) || !Number.isFinite(mergedMs) || mergedMs < startedMs) {
    throw new Error('Post-merge metrics require a Ready/intake and merge timeline ordered before the confirmed merge.');
  }
  const waitInterval = (requestedAt: string | null | undefined, decidedAt: string | null | undefined) => {
    const requested = requestedAt ? Date.parse(requestedAt) : Number.NaN;
    const decided = decidedAt ? Date.parse(decidedAt) : Number.NaN;
    return Number.isFinite(requested) && Number.isFinite(decided) && decided >= requested ? decided - requested : 0;
  };
  const humanWaitMs = input.humanWaits !== undefined
    ? input.humanWaits.reduce((sum, wait) => sum + waitInterval(wait.requestedAt, wait.decidedAt), 0)
    : (input.prApproval?.rounds ?? []).reduce((sum, round) => sum + waitInterval(round.requestedAt, round.decision?.decidedAt), 0);
  const verificationRounds = input.verification?.rounds ?? [];
  const ciRounds = verificationRounds.length || input.verification?.currentRound || 0;
  const ciFailures = verificationRounds.filter((round) => round.assessment?.status === 'failed' || (round.assessment?.failures?.length ?? 0) > 0).length;
  const reviewRounds = input.independentReview?.rounds?.length || input.independentReview?.currentRound || 0;
  const spendMicros = (input.budgetReservations ?? []).reduce((sum, reservation) => sum + (reservation.actualCostMicros ?? 0), 0);
  return {
    leadTimeMs: mergedMs - startedMs,
    humanWaitMs,
    ciRounds,
    ciFailures,
    reviewRounds,
    changedFiles: [...new Set(input.changedFiles)].sort(),
    spendMicros,
    outcome: input.outcome,
  };
}

function durationText(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return `${ms} ms`;
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  if (!remainder) return `${hours} hour${hours === 1 ? '' : 's'}`;
  return `${hours} hour${hours === 1 ? '' : 's'} ${remainder} minute${remainder === 1 ? '' : 's'}`;
}

export function documentationChangesForFiles(changedFiles: readonly string[], pullRequestUrl: string): DocumentationChangeLink[] {
  return [...new Set(changedFiles)]
    .filter((path) => /(^|\/)docs\//i.test(path) || /(^|\/)readme(\.[^/]*)?$/i.test(path))
    .sort()
    .map((path) => ({ path, url: `${pullRequestUrl}/files` }));
}

export function retroProposalLinks(input: {
  run: RunKey;
  apiBaseUrl?: string;
  agentTaskProposals?: {
    fingerprint: string;
    title: string;
    summary: string;
    status: string;
    createdTaskKey: string | null;
  }[];
  metrics: PostMergeMetrics;
}): RetroProposalLink[] {
  const base = input.apiBaseUrl?.trim().replace(/\/+$/, '');
  const runBase = base ? `${base}/runs/${encodeURIComponent(input.run.jiraKey)}/${input.run.run}` : null;
  const proposalsUrl = runBase ? `${runBase}/agent-task-proposals` : null;
  const postMergeUrl = runBase ? `${runBase}/post-merge` : null;
  const proposals: RetroProposalLink[] = (input.agentTaskProposals ?? []).map((proposal) => ({
    id: `agent-task-proposal:${proposal.fingerprint}`,
    title: proposal.title,
    detail: `${proposal.status}: ${proposal.summary}`,
    url: proposalsUrl,
  }));
  if (input.metrics.ciFailures > 0) {
    proposals.push({
      id: 'retro:ci-rework',
      title: 'Reduce CI correction rounds',
      detail: `The Run needed ${input.metrics.ciFailures} failed CI round${input.metrics.ciFailures === 1 ? '' : 's'} before merge.`,
      url: postMergeUrl,
    });
  }
  if (input.metrics.reviewRounds > 1) {
    proposals.push({
      id: 'retro:review-rework',
      title: 'Reduce independent review rework',
      detail: `The Run needed ${input.metrics.reviewRounds} independent review rounds before merge.`,
      url: postMergeUrl,
    });
  }
  return proposals;
}

function renderDeploymentEvidence(deployment: PostMergeDeployment): string {
  if (!deployment.required) return `- Not required: ${deployment.detail}`;
  const smoke = deployment.smokeCheck;
  return [
    `- Status: ${deployment.resolution ?? deployment.status}`,
    `- Target: ${deployment.target ?? 'not recorded'}`,
    `- Deployment: ${deployment.url ?? 'no link recorded'}`,
    `- Smoke test: ${smoke ? `${smoke.status} (${smoke.detail})${smoke.url ? ` ${smoke.url}` : ''}` : 'no evidence recorded'}`,
    `- Detail: ${deployment.detail}`,
  ].join('\n');
}

export function renderRunSummary(input: {
  run: RunKey;
  mergeEvent: ConfirmedMergeEvent;
  deployment: PostMergeDeployment;
  metrics: PostMergeMetrics;
  documentationChanges: DocumentationChangeLink[];
  retroProposals: RetroProposalLink[];
  links: RunSummaryLinks;
}): string {
  const changed = input.metrics.changedFiles.length ? input.metrics.changedFiles.map((file) => `\`${file}\``).join(', ') : 'none recorded';
  const documentation = input.documentationChanges.length
    ? input.documentationChanges.map((item) => `- [${item.path}](${item.url})`).join('\n')
    : '- None';
  const retro = input.retroProposals.length
    ? input.retroProposals.map((item) => `- [${item.title}](${item.url ?? input.links.summaryUrl}): ${item.detail}`).join('\n')
    : '- None';
  return [
    `# Run summary: ${input.run.jiraKey} Run ${input.run.run}`,
    '',
    `- Outcome: ${input.metrics.outcome}`,
    `- Merged PR: [#${input.mergeEvent.pullRequest.number}](${input.mergeEvent.pullRequest.url}) at ${input.mergeEvent.mergedAt}`,
    `- Merge commit: ${input.mergeEvent.mergeCommitSha ?? 'not reported'}`,
    `- Lead time: ${durationText(input.metrics.leadTimeMs)}`,
    `- Human wait: ${durationText(input.metrics.humanWaitMs)}`,
    `- CI rounds: ${input.metrics.ciRounds} (${input.metrics.ciFailures} failed)`,
    `- Review rounds: ${input.metrics.reviewRounds}`,
    `- Spend: ${input.metrics.spendMicros} micro-USD`,
    '',
    '## Deployment evidence',
    renderDeploymentEvidence(input.deployment),
    '',
    '## Changed files',
    changed,
    '',
    '## Documentation changes',
    documentation,
    '',
    '## Retro proposals',
    retro,
    '',
    `Summary link: ${input.links.summaryUrl}`,
  ].join('\n').slice(0, 30_000);
}
