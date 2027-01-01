import type { DecisionAction } from './human-decision';

export const fixtureNow = '2026-12-16T12:00:00.000Z';

export type DashboardGate = 'plan-approval' | 'pr-approval' | 'task-budget' | 'clarity-gate' | 'dependency-approval' | 'rollback-approval' | 'tool-permission' | 'provider-fallback' | 'review-discussion';
export type DashboardAction = DecisionAction;

export interface DashboardQueueItem {
  kind: 'plan' | 'pr' | 'budget' | 'clarity' | 'dependency' | 'rollback' | 'budget-hold' | 'tool-permission' | 'provider-fallback' | 'review-discussion';
  jiraKey: string;
  run: number;
  projectKey: string;
  workflowId: string;
  executionId: string;
  gate: DashboardGate;
  revision: string;
  decisionRound: number;
  reason: string;
  evidenceUrl: string;
  requestedAt: string;
  waitingMs: number;
  actions: DashboardAction[];
  title: string;
}

export interface DashboardQueue {
  generatedAt: string;
  projects: string[];
  items: DashboardQueueItem[];
}

export interface DashboardTimelineEvent {
  stepNumber: number;
  step: string;
  outcome: string;
  occurredAt: string;
  durationMs: number | null;
  detail: string;
}

export interface DashboardPlan {
  planSha256: string;
  plannerAgent: string;
  plannerMode: string;
  plan: {
    specification: string;
    acceptanceCriteria: string[];
    intendedFiles: string[];
    subtasks: { id: string; files?: string[]; module?: string | null }[];
  };
  clarity?: { status: string; action: string | null; answer: string | null };
}

export interface DashboardPrApproval {
  status: string;
  currentRound: number;
  target: {
    number: number;
    url: string;
    title: string;
    branch: string;
  };
  rounds: {
    round: number;
    revision: string;
    requestedAt: string;
    status: string;
    evidence: {
      plan: {
        sha256: string;
        specification: string;
        acceptanceCriteria: string[];
        intendedFiles: string[];
      };
      pullRequest: { number: number; url: string; title: string; branch: string; headSha: string };
      ci: { status: string; detail: string; verifiedHeadSha: string; rounds: unknown[] };
      independentReview: { status: string; detail: string; reviewedHeadSha: string; reviewerProvider: string; rounds: unknown[] };
    };
    decision: null | { actor: string; action: string; reason?: string; decidedAt: string };
  }[];
}

export interface DashboardTaskDetail {
  jiraKey: string;
  run: number;
  projectKey: string;
  workflowId: string;
  executionId: string;
  status: string;
  currentStep: string | null;
  generatedAt: string;
  pendingDecision: DashboardQueueItem | null;
  timeline: DashboardTimelineEvent[];
  plan: DashboardPlan | null;
  triage?: unknown;
  implementation?: unknown;
  verification?: unknown;
  independentReview?: { status: string; context?: { changeEvidence?: { headSha?: string } }; rounds?: {
    round: number; review: { status: string; summary: string; evidence?: { changeEvidence?: { headSha?: string } }; findings: { severity: string; location: { path: string; line?: number }; detail: string }[] };
    discussionDecision?: { action: string };
  }[] } | null;
  prApproval: DashboardPrApproval | null;
}

const planSha = 'a5'.repeat(32);
const headSha = '0123456789abcdef0123456789abcdef01234567';

export const fixtureQueueItems: DashboardQueueItem[] = [
  {
    kind: 'pr',
    jiraKey: 'BETA-42',
    run: 2,
    projectKey: 'BETA',
    workflowId: 'lead/BETA-42/2',
    executionId: '5f341c33-ff90-4ece-9382-d3efb39d4f49',
    gate: 'pr-approval',
    revision: headSha,
    decisionRound: 1,
    reason: 'Reviewed PR #73 (Reviewed implementation) at 0123456 passed CI and independent review. Approve merge readiness or reject it with a reason.',
    evidenceUrl: '/runs/BETA-42/2/pr-approval',
    requestedAt: '2026-12-16T09:00:00.000Z',
    waitingMs: 3 * 60 * 60 * 1000,
    actions: ['approve', 'reject'],
    title: 'Reviewed implementation',
  },
  {
    kind: 'plan',
    jiraKey: 'ALPHA-101',
    run: 1,
    projectKey: 'ALPHA',
    workflowId: 'lead/ALPHA-101/1',
    executionId: '4f341c33-ff90-4ece-9382-d3efb39d4f49',
    gate: 'plan-approval',
    revision: planSha,
    decisionRound: 1,
    reason: 'Risk-labelled Task plan a5a5a5a5a5a5 is ready. Approval is required before implementation.',
    evidenceUrl: '/runs/ALPHA-101/1/plan',
    requestedAt: '2026-12-16T10:30:00.000Z',
    waitingMs: 90 * 60 * 1000,
    actions: ['approve', 'reject'],
    title: 'Task plan a5a5a5a5a5a5',
  },
];

export function fixtureQueue(mode: 'queue' | 'empty' = 'queue', project?: string): DashboardQueue {
  const items = mode === 'empty' ? [] : fixtureQueueItems;
  return {
    generatedAt: fixtureNow,
    projects: [...new Set(fixtureQueueItems.map((item) => item.projectKey))].sort(),
    items: project ? items.filter((item) => item.projectKey === project) : items,
  };
}

export function fixtureTaskDetail(jiraKey: string, run: number): DashboardTaskDetail {
  const matched = fixtureQueueItems.find((item) => item.jiraKey === jiraKey && item.run === run);
  if (!matched && jiraKey === 'ALPHA-108' && run === 1) {
    const budgetDecision: DashboardQueueItem = {
      kind: 'budget',
      jiraKey: 'ALPHA-108',
      run: 1,
      projectKey: 'ALPHA',
      workflowId: 'lead/ALPHA-108/1',
      executionId: '6f341c33-ff90-4ece-9382-d3efb39d4f49',
      gate: 'task-budget',
      revision: '5-2000000-15000000',
      decisionRound: 1,
      reason: 'Task budget limit ($15.00) reached before implementation; approve an exact increase of $2.00 or refuse it.',
      evidenceUrl: 'https://github.example.test/acme/alpha/issues/108',
      requestedAt: '2026-12-16T11:40:00.000Z',
      waitingMs: 20 * 60 * 1000,
      actions: ['approve', 'reject'],
      title: 'Task budget increase approval (+$2.00)',
    };
    return {
      jiraKey: 'ALPHA-108',
      run: 1,
      projectKey: 'ALPHA',
      workflowId: budgetDecision.workflowId,
      executionId: budgetDecision.executionId,
      status: 'Awaiting Human',
      currentStep: 'implementation',
      generatedAt: fixtureNow,
      pendingDecision: budgetDecision,
      timeline: [
        { stepNumber: 1, step: 'intake', outcome: 'succeeded', occurredAt: '2026-12-16T08:30:00.000Z', durationMs: 12, detail: 'Task intake completed' },
        { stepNumber: 2, step: 'triage', outcome: 'succeeded', occurredAt: '2026-12-16T08:31:00.000Z', durationMs: 18, detail: 'Stage 1 triage completed' },
        { stepNumber: 5, step: 'implementation', outcome: 'started', occurredAt: budgetDecision.requestedAt, durationMs: null, detail: 'Waiting for explicit Task budget increase (+$2.00)' },
      ],
      plan: {
        planSha256: planSha,
        plannerAgent: 'claude-code',
        plannerMode: 'simulated',
        plan: {
          specification: '# Specification\n\nComplete ALPHA-108 implementation after approving the $2.00 Task budget increase.',
          acceptanceCriteria: ['Budget increase approved or refused by supervisor', 'CI passes'],
          intendedFiles: ['src/feature.ts', 'test/feature.test.mjs'],
          subtasks: [{ id: 'implementation', files: ['src/feature.ts'], module: 'core' }],
        },
        clarity: { status: 'complete', action: null, answer: null },
      },
      prApproval: null,
    };
  }
  if (!matched) {
    const projectKey = jiraKey.split('-')[0] || 'ALPHA';
    return {
      jiraKey,
      run,
      projectKey,
      workflowId: `lead/${jiraKey}/${run}`,
      executionId: '4f341c33-ff90-4ece-9382-d3efb39d4f49',
      status: 'In Progress',
      currentStep: 'verify',
      generatedAt: fixtureNow,
      pendingDecision: null,
      timeline: [
        { stepNumber: 1, step: 'intake', outcome: 'succeeded', occurredAt: '2026-12-16T08:00:00.000Z', durationMs: 10, detail: 'Task intake completed' },
        { stepNumber: 2, step: 'triage', outcome: 'succeeded', occurredAt: '2026-12-16T08:01:00.000Z', durationMs: 20, detail: 'Stage 1 triage completed' },
        { stepNumber: 6, step: 'verify', outcome: 'started', occurredAt: '2026-12-16T11:30:00.000Z', durationMs: null, detail: `Synthetic fixture Run for ${jiraKey} #${run}` },
      ],
      plan: {
        planSha256: planSha,
        plannerAgent: 'claude-code',
        plannerMode: 'simulated',
        plan: {
          specification: `# Specification\n\nSynthetic fixture detail for ${jiraKey} Run #${run}.`,
          acceptanceCriteria: ['CI passes', 'Independent review approves'],
          intendedFiles: ['src/feature.ts', 'test/feature.test.mjs'],
          subtasks: [{ id: 'implementation', files: ['src/feature.ts'], module: 'core' }],
        },
        clarity: { status: 'complete', action: null, answer: null },
      },
      prApproval: null,
    };
  }
  const pending = matched;
  const key = pending.jiraKey;
  const runNumber = pending.run;
  return {
    jiraKey: key,
    run: runNumber,
    projectKey: pending.projectKey,
    workflowId: pending.workflowId,
    executionId: pending.executionId,
    status: 'Awaiting Human',
    currentStep: pending.kind === 'pr' ? 'human-approval' : 'plan',
    generatedAt: fixtureNow,
    pendingDecision: pending,
    timeline: [
      { stepNumber: 1, step: 'intake', outcome: 'succeeded', occurredAt: '2026-12-16T08:00:00.000Z', durationMs: 10, detail: 'Task intake completed' },
      { stepNumber: 2, step: 'triage', outcome: 'succeeded', occurredAt: '2026-12-16T08:01:00.000Z', durationMs: 20, detail: 'Stage 1 triage completed' },
      { stepNumber: 8, step: 'human-approval', outcome: 'started', occurredAt: pending.requestedAt, durationMs: null, detail: 'Real execution started' },
    ],
    plan: {
      planSha256: planSha,
      plannerAgent: 'claude-code',
      plannerMode: 'simulated',
      plan: {
        specification: '# Specification\n\nImplement the reviewed slice with a small, testable diff.',
        acceptanceCriteria: ['CI passes', 'Independent review approves', 'The supervisor can inspect evidence'],
        intendedFiles: ['src/feature.ts', 'test/feature.test.mjs'],
        subtasks: [{ id: 'implementation', files: ['src/feature.ts'], module: 'core' }],
      },
      clarity: { status: 'complete', action: null, answer: null },
    },
    prApproval: pending.kind === 'pr' ? {
      status: 'awaiting-decision',
      currentRound: 1,
      target: {
        number: 73,
        url: 'https://github.example.test/acme/project/pull/73',
        title: 'Reviewed implementation',
        branch: 'pc-erwin/beta-42/run-2',
      },
      rounds: [{
        round: 1,
        revision: headSha,
        requestedAt: '2026-12-16T09:00:00.000Z',
        status: 'awaiting-decision',
        evidence: {
          plan: {
            sha256: planSha,
            specification: '# Specification\n\nImplement the reviewed slice with a small, testable diff.',
            acceptanceCriteria: ['CI passes', 'Independent review approves', 'The supervisor can inspect evidence'],
            intendedFiles: ['src/feature.ts', 'test/feature.test.mjs'],
          },
          pullRequest: {
            number: 73,
            url: 'https://github.example.test/acme/project/pull/73',
            title: 'Reviewed implementation',
            branch: 'pc-erwin/beta-42/run-2',
            headSha,
          },
          ci: { status: 'verified', detail: 'All required checks passed at the reviewed head.', verifiedHeadSha: headSha, rounds: [] },
          independentReview: { status: 'approved', detail: 'Approved without blocking findings.', reviewedHeadSha: headSha, reviewerProvider: 'codex', rounds: [] },
        },
        decision: null,
      }],
    } : null,
  };
}

export function validateDecisionInput(input: { action: DashboardAction; reason: string }): string | null {
  if (input.action === 'reject' && !input.reason.trim()) return 'A rejection reason is required.';
  if (input.action === 'grill' && !input.reason.trim()) return 'Readiness answers are required.';
  if (input.action === 'grill' && input.reason.trim().length > 2000) return 'Readiness answers must be 2000 characters or fewer.';
  if (input.action === 'reject' && input.reason.trim().length > 500) return 'A rejection reason must be 500 characters or fewer.';
  return null;
}

export function decisionOutcomeMessage(result: {
  status: 'accepted' | 'duplicate' | 'stale' | 'invalid' | 'unauthorized';
  current?: { actor: string; action: string; reason?: string; decidedAt: string } | null;
}): string {
  const actor = result.current?.actor ? ` by ${result.current.actor}` : '';
  if (result.status === 'accepted') return `Decision recorded${actor}.`;
  if (result.status === 'duplicate') return `A decision was already recorded${actor}; the dashboard did not change it.`;
  if (result.status === 'stale') return `This decision is stale. The current answer was already recorded${actor}.`;
  if (result.status === 'unauthorized') return 'This actor is not authorized to decide.';
  return 'The decision is invalid for the current gate.';
}

export const fixtureModeCopy = {
  loading: { title: 'Loading dashboard data', body: 'Waiting for the Fastify API response.' },
  empty: { title: 'No decisions waiting', body: 'The human queue is empty for the selected project.' },
  error: { title: 'Dashboard data unavailable', body: 'The Fastify API could not be reached. Retry after the local stack is healthy.' },
  stale: { title: 'Decision already recorded', body: 'Slack or another dashboard session answered this gate. The recorded outcome is shown without changing it.' },
} as const;

export function formatElapsed(waitingMs: number): string {
  const minutes = Math.max(0, Math.floor(waitingMs / 60_000));
  if (minutes < 1) return 'under 1m';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  if (hours < 24) return remainder ? `${hours}h ${remainder}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const hourRemainder = hours % 24;
  return hourRemainder ? `${days}d ${hourRemainder}h` : `${days}d`;
}
