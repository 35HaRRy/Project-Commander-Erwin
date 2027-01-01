import type { Pool } from 'pg';
import type { DashboardQueueItem } from './dashboard-ui-contract';
import { decisionActions, type DecisionAction } from './human-decision';

type ExtraGate = 'clarity-gate' | 'dependency-approval' | 'task-budget' | 'rollback-approval' | 'tool-permission' | 'provider-fallback' | 'review-discussion';
interface RequestRow {
  jira_key: string;
  run: number;
  execution_id: string;
  workflow_id: string | null;
  gate: ExtraGate;
  revision: string;
  decision_round: number;
  requested_at: Date | string;
  reason: string | null;
  actions: DecisionAction[] | null;
}
interface BudgetCheckpointRow {
  jira_key: string;
  run: number;
  workflow_id: string;
  execution_id: string;
  checkpoint_id: string;
  detail: string;
  created_at: Date | string;
}
const gates: Record<ExtraGate, { kind: DashboardQueueItem['kind']; title: string; actions: DecisionAction[] }> = {
  'clarity-gate': {kind: 'clarity', title: 'Missing Task information', actions: ['grill', 'start-as-is']},
  'dependency-approval': {kind: 'dependency', title: 'New dependency approval', actions: ['approve', 'reject']},
  'task-budget': {kind: 'budget', title: 'Task budget increase approval', actions: ['approve', 'reject']},
  'review-discussion': {kind: 'review-discussion', title: 'Needs Discussion review', actions: ['grill', 'reject']},
  'provider-fallback': {kind:'provider-fallback',title:'Provider fallback approval',actions:['approve','reject']},
  'tool-permission': {kind: 'tool-permission', title: 'Tool permission approval', actions: ['approve', 'reject']},
  'rollback-approval': {kind: 'rollback', title: 'Deployment rollback approval', actions: ['approve', 'reject']},
};
function evidencePath(gate: ExtraGate, key: string, run: number) {
  const prefix = `/runs/${encodeURIComponent(key)}/${run}`;
  switch (gate) {
    case 'task-budget': return `/dashboard/budgets?project=${encodeURIComponent(key.split('-', 1)[0])}`;
    case 'review-discussion':
    case 'provider-fallback':
    case 'tool-permission':
    case 'clarity-gate': return `/dashboard/tasks/${encodeURIComponent(key)}/${run}`;
    case 'dependency-approval': return `${prefix}/implementation`;
    case 'rollback-approval': return `${prefix}/deployment`;
  }
}
function budgetAmount(revision: string) {
  const raw = revision.split('-')[1];
  if (!raw || !/^\d+$/.test(raw)) return '';
  const micros = Number(raw);
  if (!Number.isSafeInteger(micros) || micros <= 0) return '';
  return ` (+$${micros % 10_000 === 0 ? (micros / 1_000_000).toFixed(2) : (micros / 1_000_000).toFixed(6).replace(/0+$/, '').replace(/\.$/, '')})`;
}
function requestItem(row: RequestRow, now: Date): DashboardQueueItem | null {
  const config = gates[row.gate];
  if (!config) return null;
  const requestedAt = new Date(row.requested_at).toISOString();
  // Legacy rows predate request text. Use a bounded, gate-specific explanation;
  // never reconstruct an action or amount that wasn't recorded.
  const amount = row.gate === 'task-budget' ? budgetAmount(row.revision) : '';
  const title = config.title + amount;
  const actions = row.actions
    ? [...new Set(row.actions.filter(action => decisionActions.includes(action) && config.actions.includes(action)))]
    : config.actions;
  if (!actions.length) return null;
  return {
    kind: config.kind, jiraKey: row.jira_key, projectKey: row.jira_key.split('-', 1)[0], run: Number(row.run),
    workflowId: row.workflow_id ?? `lead/${row.jira_key}/${row.run}`, executionId: row.execution_id,
    gate: row.gate, revision: row.revision, decisionRound: Number(row.decision_round),
    reason: row.reason ?? (row.gate === 'task-budget'
      ? `Task budget limit reached; approve the requested increase${amount} or refuse it.`
      : `${title}; inspect the Run evidence before deciding.`),
    evidenceUrl: evidencePath(row.gate, row.jira_key, row.run), requestedAt,
    waitingMs: Math.max(0, now.getTime() - Date.parse(requestedAt)), actions, title,
  };
}

export function compareDecisionPriority(left: DashboardQueueItem, right: DashboardQueueItem): number {
  return Number(right.gate === 'rollback-approval') - Number(left.gate === 'rollback-approval')
    || Date.parse(left.requestedAt) - Date.parse(right.requestedAt);
}

export async function readAdditionalDecisionQueue(pool: Pool, now: Date): Promise<DashboardQueueItem[]> {
  const [requests, checkpoints] = await Promise.all([
    pool.query<RequestRow>(`
      WITH latest AS (
        SELECT DISTINCT ON (hdr.jira_key, hdr.run, hdr.execution_id, hdr.gate, CASE WHEN hdr.gate = 'tool-permission' THEN hdr.revision ELSE '' END)
          hdr.*
        FROM human_decision_requests hdr
        WHERE hdr.gate IN ('clarity-gate', 'dependency-approval', 'task-budget', 'rollback-approval', 'tool-permission', 'provider-fallback', 'review-discussion')
        ORDER BY hdr.jira_key, hdr.run, hdr.execution_id, hdr.gate, CASE WHEN hdr.gate = 'tool-permission' THEN hdr.revision ELSE '' END,
          hdr.requested_at DESC, hdr.decision_round DESC, hdr.revision DESC
      )
      SELECT hdr.jira_key, hdr.run, hdr.execution_id, hdr.gate, hdr.revision,
        hdr.decision_round, hdr.requested_at, hdr.reason, hdr.actions,
        COALESCE(hdr.workflow_id, (
          SELECT e.workflow_id FROM lead_events_with_archive e
          WHERE e.jira_key = hdr.jira_key AND e.run = hdr.run AND e.execution_id = hdr.execution_id
          ORDER BY e.occurred_at DESC LIMIT 1
        ), (
          SELECT 'jira-lead/' || j.jira_key || '/' || j.run::text FROM jira_runs j
          WHERE j.jira_key = hdr.jira_key AND j.run = hdr.run AND j.execution_id = hdr.execution_id
        )) AS workflow_id FROM latest hdr
      WHERE (hdr.gate <> 'tool-permission' OR EXISTS (
        SELECT 1 FROM tool_permission_requests t WHERE t.jira_key = hdr.jira_key AND t.run = hdr.run
          AND t.execution_id = hdr.execution_id AND t.revision = hdr.revision AND t.status = 'pending'
          AND t.expires_at > clock_timestamp() AND t.live_until > clock_timestamp()
      ))
      AND NOT EXISTS (
        SELECT 1 FROM human_decisions hd
        WHERE hd.jira_key = hdr.jira_key AND hd.run = hdr.run AND hd.execution_id = hdr.execution_id
          AND hd.gate = hdr.gate AND hd.revision = hdr.revision AND hd.decision_round = hdr.decision_round
      )
      AND NOT EXISTS (
        SELECT 1 FROM lead_events_with_archive e
        WHERE e.jira_key = hdr.jira_key AND e.run = hdr.run
          AND e.occurred_at > hdr.requested_at
          AND (e.execution_id <> hdr.execution_id OR
            (e.execution_id = hdr.execution_id AND e.outcome IN ('failed', 'rejected', 'cancelled', 'succeeded')))
      )
      AND NOT EXISTS (
        SELECT 1 FROM run_cancellations cancelled
        WHERE cancelled.jira_key = hdr.jira_key AND cancelled.run = hdr.run
          AND cancelled.execution_id = hdr.execution_id AND cancelled.recovered_at IS NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM human_decision_requests newer
        WHERE newer.jira_key = hdr.jira_key AND newer.run = hdr.run
          AND newer.execution_id <> hdr.execution_id AND newer.requested_at > hdr.requested_at
      )`),
    pool.query<BudgetCheckpointRow>(`
      WITH latest AS (
        SELECT DISTINCT ON (jira_key, run) *
        FROM run_recovery_checkpoints
        ORDER BY jira_key, run, created_at DESC, checkpoint_id DESC
      )
      SELECT c.jira_key, c.run, c.workflow_id, c.execution_id, c.checkpoint_id, c.detail, c.created_at
      FROM latest c
      WHERE c.kind = 'budget-block' AND c.status = 'waiting'
      AND (c.budget_hold IS NOT NULL OR c.required_budget_increase_micros IS NOT NULL)
      AND NOT EXISTS (
        SELECT 1 FROM run_cancellations cancelled
        WHERE cancelled.jira_key = c.jira_key AND cancelled.run = c.run
          AND cancelled.execution_id = c.execution_id AND cancelled.recovered_at IS NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM lead_events_with_archive e
        WHERE e.jira_key = c.jira_key AND e.run = c.run AND e.occurred_at > c.created_at
          AND (e.execution_id <> c.execution_id OR e.outcome IN ('failed', 'rejected', 'cancelled', 'succeeded'))
      )`),
  ]);
  const items: DashboardQueueItem[] = requests.rows.flatMap(row => {
    const item = requestItem(row, now);
    return item ? [item] : [];
  });
  for (const c of checkpoints.rows) {
    const requestedAt = new Date(c.created_at).toISOString();
    items.push({
      kind: 'budget-hold', jiraKey: c.jira_key, projectKey: c.jira_key.split('-', 1)[0], run: Number(c.run),
      workflowId: c.workflow_id, executionId: c.execution_id, gate: 'task-budget', revision: c.checkpoint_id,
      decisionRound: 1, reason: c.detail, evidenceUrl: evidencePath('task-budget', c.jira_key, c.run),
      requestedAt, waitingMs: Math.max(0, now.getTime() - Date.parse(requestedAt)), actions: [],
      title: 'Budget hold decision',
    });
  }
  return items.sort(compareDecisionPriority);
}
