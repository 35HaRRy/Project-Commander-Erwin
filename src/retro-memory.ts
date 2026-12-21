import { createHash } from 'node:crypto';
import type { RunKey } from './contracts';
import type { PostMergeDeployment, PostMergeMetrics } from './post-merge';
import type { VerificationFailure } from './verification';
import type { ReviewFinding } from './independent-review';

export const VERIFIED_INVALIDATION_SOURCES = ['code', 'test-result', 'user'] as const;
export type VerifiedInvalidationSource = (typeof VERIFIED_INVALIDATION_SOURCES)[number];
export type ProposalSourceKind = VerifiedInvalidationSource | 'review' | 'workflow-event';
export type MemoryProposalKind = 'memory' | 'skill' | 'invalidation';
export type MemoryType = 'semantic' | 'procedural';
export type MemoryScope = 'project' | 'global';
export type RetroCategory =
  | 'observed-error'
  | 'review-finding'
  | 'repeated-work'
  | 'operator-correction'
  | 'invalidation';

export interface ProposalEvidenceItem {
  source: string;
  ref: string;
  summary: string;
  observedAt?: string;
}

export interface MemoryProposal {
  jiraKey: string;
  run: number;
  proposalFingerprint: string;
  proposalKind: MemoryProposalKind;
  memoryType: MemoryType;
  scope: MemoryScope;
  projectKey: string | null;
  targetPath: string;
  category: RetroCategory;
  title: string;
  lesson: string;
  evidence: ProposalEvidenceItem[];
  sourceKind: ProposalSourceKind;
  invalidatesEntryId: string | null;
  writtenBy: 'code';
}

export interface MemoryProposalEvent extends MemoryProposal {
  eventId: string;
  workflowId: string;
  executionId: string;
  occurredAt: string;
}

export interface RetroRunRecord {
  jiraKey: string;
  run: number;
  projectKey: string;
  workflowId: string;
  executionId: string;
  status: 'running' | 'completed' | 'failed';
  attempts: number;
  proposalCount: number;
  detail: string;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export class UnverifiedInvalidationSourceError extends Error {
  readonly sourceKind: string;

  constructor(sourceKind: string) {
    super(
      `Cannot invalidate memory from unverified source "${sourceKind}". Only verified sources (${VERIFIED_INVALIDATION_SOURCES.join(', ')}) can invalidate a prior memory entry.`,
    );
    this.name = 'UnverifiedInvalidationSourceError';
    this.sourceKind = sourceKind;
  }
}

export interface RetroVerificationInput {
  currentRound?: number;
  rounds?: {
    round?: number;
    assessment?: {
      headSha?: string;
      status?: string;
      failures?: VerificationFailure[] | null;
    } | null;
  }[];
}

export interface RetroReviewInput {
  currentRound?: number;
  reviewerProvider?: string;
  rounds?: {
    round?: number;
    headSha?: string;
    review?: {
      status?: string;
      summary?: string;
      findings?: ReviewFinding[] | null;
      evidence?: {
        changeEvidence?: { headSha?: string | null } | null;
        ciEvidence?: { headSha?: string | null } | null;
      } | null;
    } | null;
  }[];
}

export interface RetroOperatorCorrectionInput {
  gate: string;
  revision: string;
  actor: string;
  reason?: string | null;
  decidedAt: string;
}

export interface RetroAgentTaskProposalInput {
  fingerprint: string;
  kind: string;
  title: string;
  summary: string;
  status: string;
}

export interface BuildRetroProposalsInput {
  run: RunKey;
  projectKey?: string;
  verification?: RetroVerificationInput | null;
  independentReview?: RetroReviewInput | null;
  operatorCorrections?: RetroOperatorCorrectionInput[];
  deployment?: PostMergeDeployment | null;
  metrics?: Pick<PostMergeMetrics, 'ciRounds' | 'ciFailures' | 'reviewRounds' | 'outcome'> | null;
  agentTaskProposals?: RetroAgentTaskProposalInput[];
  mergeConflictRounds?: number;
}

export interface CreateInvalidationProposalInput {
  run: RunKey;
  scope: MemoryScope;
  projectKey?: string | null;
  invalidatesEntryId: string;
  targetPath: string;
  title: string;
  lesson: string;
  sourceKind: string;
  evidence: ProposalEvidenceItem[];
}

const projectKeyPattern = /^[A-Z][A-Z0-9_]{1,19}$/;

export function deriveProjectKey(jiraKey: string): string {
  const prefix = jiraKey.split('-')[0]?.trim().toUpperCase() ?? '';
  if (!projectKeyPattern.test(prefix)) {
    throw new Error(`Cannot derive valid project key from Jira key "${jiraKey}".`);
  }
  return prefix;
}

export function isVerifiedInvalidationSource(source: string): source is VerifiedInvalidationSource {
  return (VERIFIED_INVALIDATION_SOURCES as readonly string[]).includes(source);
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || 'general';
}

function bounded(value: string, max: number): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  const codePoints = Array.from(clean);
  const sliced = codePoints.length > max ? codePoints.slice(0, max).join('') : clean;
  // Strip any lone UTF-16 surrogates so PostgreSQL JSONB never rejects invalid Unicode.
  return sliced.replace(/[\uD800-\uDFFF]/g, (ch, offset, str) => {
    const code = ch.charCodeAt(0);
    if (code >= 0xD800 && code <= 0xDBFF) {
      const next = str.charCodeAt(offset + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) return ch;
      return '';
    }
    const prev = str.charCodeAt(offset - 1);
    if (prev >= 0xD800 && prev <= 0xDBFF) return ch;
    return '';
  });
}

export function computeProposalFingerprint(input: {
  jiraKey: string;
  run: number;
  proposalKind: MemoryProposalKind;
  scope: MemoryScope;
  projectKey: string | null;
  targetPath: string;
  category: RetroCategory;
  title: string;
  invalidatesEntryId: string | null;
  discriminator?: string;
}): string {
  const payload = [
    input.jiraKey,
    String(input.run),
    input.proposalKind,
    input.scope,
    input.projectKey ?? '',
    input.targetPath.toLowerCase(),
    input.category,
    input.title.toLowerCase().trim(),
    (input.invalidatesEntryId ?? '').toLowerCase().trim(),
    ...(input.discriminator ? [input.discriminator.toLowerCase().trim()] : []),
  ].join('|');
  return createHash('sha256').update(payload).digest('hex');
}

function makeProposal(params: {
  run: RunKey;
  proposalKind: MemoryProposalKind;
  memoryType: MemoryType;
  scope: MemoryScope;
  projectKey: string | null;
  targetPath: string;
  category: RetroCategory;
  title: string;
  lesson: string;
  evidence: ProposalEvidenceItem[];
  sourceKind: ProposalSourceKind;
  invalidatesEntryId?: string | null;
  discriminator?: string;
}): MemoryProposal {
  const invalidatesEntryId = params.invalidatesEntryId ?? null;
  const title = bounded(params.title, 200);
  const lesson = bounded(params.lesson, 4000);
  const targetPath = bounded(params.targetPath, 300);
  if (!title) throw new Error('Memory proposal requires a non-empty title.');
  if (!lesson) throw new Error('Memory proposal requires a non-empty lesson.');
  if (!targetPath) throw new Error('Memory proposal requires a non-empty targetPath.');
  if (!params.evidence.length) throw new Error('Memory proposal requires at least one evidence item.');
  if (params.scope === 'project' && (!params.projectKey || !projectKeyPattern.test(params.projectKey))) {
    throw new Error('Project-scoped memory proposal requires a valid projectKey.');
  }
  if (params.scope === 'global' && params.projectKey !== null) {
    throw new Error('Global-scoped memory proposal must have projectKey set to null.');
  }
  const proposalFingerprint = computeProposalFingerprint({
    jiraKey: params.run.jiraKey,
    run: params.run.run,
    proposalKind: params.proposalKind,
    scope: params.scope,
    projectKey: params.projectKey,
    targetPath,
    category: params.category,
    title,
    invalidatesEntryId,
    discriminator: params.discriminator,
  });
  return {
    jiraKey: params.run.jiraKey,
    run: params.run.run,
    proposalFingerprint,
    proposalKind: params.proposalKind,
    memoryType: params.memoryType,
    scope: params.scope,
    projectKey: params.projectKey,
    targetPath,
    category: params.category,
    title,
    lesson,
    evidence: params.evidence.map((item) => ({
      source: bounded(item.source, 100),
      ref: bounded(item.ref, 300),
      summary: bounded(item.summary, 1000),
      ...(item.observedAt ? { observedAt: item.observedAt } : {}),
    })),
    sourceKind: params.sourceKind,
    invalidatesEntryId,
    writtenBy: 'code',
  };
}

export function createInvalidationProposal(input: CreateInvalidationProposalInput): MemoryProposal {
  if (!isVerifiedInvalidationSource(input.sourceKind)) {
    throw new UnverifiedInvalidationSourceError(input.sourceKind);
  }
  const entryId = input.invalidatesEntryId.trim();
  if (!entryId || entryId.length > 300) {
    throw new Error('Invalidation proposal requires a bounded invalidatesEntryId.');
  }
  const projectKey = input.scope === 'project'
    ? (input.projectKey?.trim().toUpperCase() || deriveProjectKey(input.run.jiraKey))
    : null;
  if (!Array.isArray(input.evidence) || input.evidence.length === 0) {
    throw new Error('Invalidation proposal requires at least one verified evidence item.');
  }
  return makeProposal({
    run: input.run,
    proposalKind: 'invalidation',
    memoryType: 'semantic',
    scope: input.scope,
    projectKey,
    targetPath: input.targetPath,
    category: 'invalidation',
    title: input.title,
    lesson: input.lesson,
    evidence: input.evidence,
    sourceKind: input.sourceKind,
    invalidatesEntryId: entryId,
  });
}

export function buildRetroProposals(input: BuildRetroProposalsInput): MemoryProposal[] {
  const projectKey = (input.projectKey?.trim().toUpperCase() || deriveProjectKey(input.run.jiraKey));
  const proposals = new Map<string, MemoryProposal>();
  const add = (proposal: MemoryProposal) => {
    if (!proposals.has(proposal.proposalFingerprint)) {
      proposals.set(proposal.proposalFingerprint, proposal);
    }
  };

  // 1. Observed errors: CI verification failures and failed deployments
  const verificationRounds = input.verification?.rounds ?? [];
  const checkFailureCounts = new Map<string, { count: number; kind: string; evidence: ProposalEvidenceItem[] }>();

  for (const round of verificationRounds) {
    const failures = round.assessment?.failures ?? [];
    const headSha = round.assessment?.headSha ?? 'unknown-revision';
    for (const failure of failures) {
      const checkName = failure.name.trim() || 'ci-check';
      const evidenceItem: ProposalEvidenceItem = {
        source: 'test-result',
        ref: failure.url ?? `ci:${checkName}:${headSha.slice(0, 12)}`,
        summary: `${checkName} (${failure.kind}): ${failure.detail}`,
      };
      const entry = checkFailureCounts.get(checkName) ?? { count: 0, kind: failure.kind, evidence: [] };
      entry.count += 1;
      entry.evidence.push(evidenceItem);
      checkFailureCounts.set(checkName, entry);

      add(makeProposal({
        run: input.run,
        proposalKind: 'memory',
        memoryType: 'semantic',
        scope: 'project',
        projectKey,
        targetPath: `memory/errors-${slugify(checkName)}.md`,
        category: 'observed-error',
        title: `Prevent ${checkName} failure`,
        lesson: `Observed ${failure.kind} check failure in ${checkName}: ${failure.detail}`,
        evidence: [evidenceItem],
        sourceKind: 'test-result',
        discriminator: `${checkName}:${failure.kind}:${failure.cause}:${failure.detail}`,
      }));
    }
  }

  if (input.deployment?.required && input.deployment.status === 'failed') {
    add(makeProposal({
      run: input.run,
      proposalKind: 'memory',
      memoryType: 'semantic',
      scope: 'project',
      projectKey,
      targetPath: 'memory/deployment-failures.md',
      category: 'observed-error',
      title: 'Prevent post-merge deployment failure',
      lesson: `Post-merge deployment failed: ${input.deployment.detail}`,
      evidence: [{
        source: 'workflow-event',
        ref: input.deployment.url ?? `deploy:${input.run.jiraKey}:${input.run.run}`,
        summary: input.deployment.detail,
      }],
      sourceKind: 'workflow-event',
    }));
  }

  // 2. Independent review findings
  const reviewRounds = input.independentReview?.rounds ?? [];
  const rejectedReviewEvidence: ProposalEvidenceItem[] = [];
  for (const round of reviewRounds) {
    const findings = round.review?.findings ?? [];
    const headSha = round.headSha
      ?? round.review?.evidence?.changeEvidence?.headSha
      ?? round.review?.evidence?.ciEvidence?.headSha
      ?? 'unknown-revision';
    if (round.review?.status === 'rejected') {
      rejectedReviewEvidence.push({
        source: 'review',
        ref: `review:${input.run.jiraKey}:${input.run.run}:round-${round.round ?? 1}:${headSha.slice(0, 12)}`,
        summary: round.review.summary || 'Independent review requested changes',
      });
    }
    for (const finding of findings) {
      const locationPath = finding.location?.path || 'repository';
      const lineSuffix = finding.location?.line ? `:${finding.location.line}` : '';
      add(makeProposal({
        run: input.run,
        proposalKind: 'memory',
        memoryType: 'semantic',
        scope: 'project',
        projectKey,
        targetPath: `memory/review-${slugify(locationPath)}.md`,
        category: 'review-finding',
        title: `Address ${finding.severity} review pattern in ${locationPath}`,
        lesson: `Independent review (${finding.severity}) on ${locationPath}${lineSuffix}: ${finding.detail}`,
        evidence: [{
          source: 'review',
          ref: `${locationPath}${lineSuffix}@${headSha.slice(0, 12)}`,
          summary: finding.detail,
        }],
        sourceKind: 'review',
        discriminator: `${locationPath}${lineSuffix}:${finding.severity}:${finding.detail}`,
      }));
    }
  }

  // 3. Repeated work -> procedural skill proposals
  for (const [checkName, stats] of checkFailureCounts.entries()) {
    if (stats.count >= 2) {
      add(makeProposal({
        run: input.run,
        proposalKind: 'skill',
        memoryType: 'procedural',
        scope: 'project',
        projectKey,
        targetPath: `skills/${slugify(`verify-${checkName}`)}/SKILL.md`,
        category: 'repeated-work',
        title: `Checklist skill for repeated ${checkName} failures`,
        lesson: `Check "${checkName}" failed ${stats.count} times in the same Run. Capture a reusable pre-flight verification skill so future Tasks catch this locally before pushing.`,
        evidence: stats.evidence,
        sourceKind: 'test-result',
      }));
    }
  }

  const totalReviewRounds = reviewRounds.length || input.independentReview?.currentRound || input.metrics?.reviewRounds || 0;
  if (totalReviewRounds > 1) {
    const evidence = rejectedReviewEvidence.length > 0
      ? rejectedReviewEvidence
      : [{
          source: 'review',
          ref: `review:${input.run.jiraKey}:${input.run.run}`,
          summary: `Run required ${totalReviewRounds} independent review rounds before merge.`,
        }];
    add(makeProposal({
      run: input.run,
      proposalKind: 'skill',
      memoryType: 'procedural',
      scope: 'project',
      projectKey,
      targetPath: `skills/${slugify(`review-checklist-${projectKey}`)}/SKILL.md`,
      category: 'repeated-work',
      title: 'Pre-review self-check skill for repeated review rounds',
      lesson: `The Run required ${totalReviewRounds} independent review rounds. Capture a procedural self-review checklist skill to eliminate recurring review rework.`,
      evidence,
      sourceKind: 'review',
    }));
  }

  if ((input.mergeConflictRounds ?? 0) > 0) {
    add(makeProposal({
      run: input.run,
      proposalKind: 'skill',
      memoryType: 'procedural',
      scope: 'project',
      projectKey,
      targetPath: `skills/${slugify(`merge-isolation-${projectKey}`)}/SKILL.md`,
      category: 'repeated-work',
      title: 'Reduce merge conflict rework',
      lesson: `The Run hit ${input.mergeConflictRounds} merge conflict round(s). Capture a branch-isolation and rebase skill for parallel Tasks.`,
      evidence: [{
        source: 'workflow-event',
        ref: `merge:${input.run.jiraKey}:${input.run.run}`,
        summary: `Observed ${input.mergeConflictRounds} merge conflict round(s) before merge.`,
      }],
      sourceKind: 'workflow-event',
    }));
  }

  // 4. Operator corrections (human rejections / explicit supervisor guidance)
  for (const correction of input.operatorCorrections ?? []) {
    const reason = correction.reason?.trim() || `Operator rejected ${correction.gate} without extra detail`;
    add(makeProposal({
      run: input.run,
      proposalKind: 'memory',
      memoryType: 'semantic',
      scope: 'project',
      projectKey,
      targetPath: `memory/operator-corrections-${slugify(correction.gate)}.md`,
      category: 'operator-correction',
      title: `Follow operator guidance for ${correction.gate}`,
      lesson: `Operator ${correction.actor} corrected ${correction.gate} on revision ${correction.revision.slice(0, 12)}: ${reason}`,
      evidence: [{
        source: 'user',
        ref: `decision:${correction.gate}:${correction.revision.slice(0, 12)}:${correction.actor}`,
        summary: reason,
        observedAt: correction.decidedAt,
      }],
      sourceKind: 'user',
      discriminator: `${correction.gate}:${correction.actor}:${reason}`,
    }));
  }

  return [...proposals.values()];
}
