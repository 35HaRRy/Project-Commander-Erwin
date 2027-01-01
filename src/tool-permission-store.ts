import { setTimeout as delay } from 'node:timers/promises';
import type { Pool, PoolClient } from 'pg';
import type { RunIdentity } from './contracts';
import { createDecisionGate, type DecisionReply, type DecisionResult } from './human-decision';
import { projectKeyFromJiraKey } from './auth';
import { readToolPermissionRules, type ToolPermissionPolicy, type ToolPermissionRequest } from './tool-permissions';
import { emitTelemetry } from './telemetry';

export const toolPermissionGate = 'tool-permission';
const leaseMs = 90_000;

async function transact<T>(pool: Pool, work: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await work(db);
    await db.query('COMMIT');
    return result;
  } catch (error) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally { db.release(); }
}

const exact = 'jira_key = $1 AND run = $2 AND execution_id = $3 AND revision = $4';
function binding(run: RunIdentity, revision: string) { return [run.jiraKey, run.run, run.executionId, revision]; }
const notCancelled = `NOT EXISTS (
  SELECT 1 FROM run_cancellations c WHERE c.jira_key = $1 AND c.run = $2
    AND c.execution_id = $3 AND c.recovered_at IS NULL)`;

export function toolPermissionStore(pool: Pool) {
  return {
    async open(run: RunIdentity, step: number, request: ToolPermissionRequest, timeoutMs = leaseMs) {
      if (!request.isActive()) return false;
      const target = /^[A-Za-z0-9_./@+-]{1,300}$/.test(request.target) ? request.target : '[path withheld; exact request bound by revision]';
      // No content, command, URL, raw ACP session or RPC id enters persistent evidence.
      const reason = `Allow one ${request.role} ${request.action} of ${target}? This authorization expires with the live request; it cannot approve another operation.`;
      return transact(pool, async db => {
        const args = binding(run, request.revision);
        const inserted = await db.query(`
          INSERT INTO tool_permission_requests
            (jira_key, run, execution_id, revision, workflow_id, role, step_number, expires_at, live_until)
          SELECT $1, $2, $3, $4, $5, $6, $7, clock_timestamp() + $8::integer * interval '1 millisecond', clock_timestamp() + interval '5 seconds'
          WHERE ${notCancelled}
          ON CONFLICT DO NOTHING`, [...args, run.workflowId, request.role, step, Math.max(1, Math.min(leaseMs, timeoutMs))]);
        if (inserted.rowCount !== 1) return false;
        await db.query(`
          INSERT INTO human_decision_requests (jira_key, run, execution_id, gate, revision, decision_round, workflow_id, reason, actions)
          VALUES ($1, $2, $3, 'tool-permission', $4, 1, $5, $6, ARRAY['approve','reject']::text[])`,
          [...args, run.workflowId, reason]);
        return true;
      });
    },
    async submit(run: RunIdentity, reply: DecisionReply): Promise<DecisionResult> {
      if (reply.verifiedByServer !== true || !reply.channel || !['slack', 'dashboard', 'api'].includes(reply.channel)
        || !reply.actor?.trim()) return { status: 'unauthorized' };
      if (reply.jiraKey !== run.jiraKey || reply.run !== run.run || reply.executionId !== run.executionId
        || reply.gate !== toolPermissionGate || (reply.decisionRound ?? 1) !== 1 || !/^[a-f0-9]{64}$/.test(reply.revision)) {
        return { status: 'stale', current: null };
      }
      const args = binding(run, reply.revision);
      const answer = await transact<DecisionResult>(pool, async db => {
        const { rows: [lease] } = await db.query<{ status: string; active: boolean }>(
          `SELECT status, (expires_at > clock_timestamp() AND live_until > clock_timestamp() AND ${notCancelled}) AS active
             FROM tool_permission_requests WHERE ${exact} AND workflow_id = $5 FOR UPDATE`, [...args, run.workflowId]);
        if (!lease || !lease.active || lease.status !== 'pending') {
          const { rows: [existing] } = await db.query<{ actor: string; action: 'approve' | 'reject'; reason: string | null; decided_at: Date; channel: DecisionReply['channel'] }>(
            `SELECT actor, action, reason, decided_at, channel FROM human_decisions WHERE ${exact} AND gate = 'tool-permission' AND decision_round = 1`, args);
          // An exact previously recorded answer is auditable, not reusable. Expired
          // unanswered requests and wrong revisions remain stale.
          return existing ? { status: 'duplicate', current: { gate: toolPermissionGate, revision: reply.revision, decisionRound: 1,
            actor: existing.actor, action: existing.action, decidedAt: existing.decided_at.toISOString(),
            ...(existing.reason ? { reason: existing.reason } : {}), channel: existing.channel } } : { status: 'stale', current: null };
        }
        const gate = createDecisionGate(run, { gate: toolPermissionGate, revision: reply.revision, decisionRound: 1,
          reason: 'Host-mediated tool decision', evidenceUrl: '', actions: ['approve','reject'] }, '', Date.now);
        const result = gate.submit(reply);
        if (result.status !== 'accepted' || !result.current) return result;
        const outcome = result.current;
        // The lock may have been held across the lease deadline or cancellation.
        // Check again at the actual transition, before appending an answer.
        const accepted = await db.query(`UPDATE tool_permission_requests SET status = $5
          WHERE ${exact} AND status = 'pending' AND expires_at > clock_timestamp()
            AND live_until > clock_timestamp() AND ${notCancelled}`, [...args, outcome.action === 'approve' ? 'approved' : 'rejected']);
        if (accepted.rowCount !== 1) return { status: 'stale', current: null };
        await db.query(`
          INSERT INTO human_decisions (jira_key, run, execution_id, gate, revision, actor, action, reason, decided_at, decision_round, channel)
          VALUES ($1,$2,$3,'tool-permission',$4,$5,$6,$7,$8,1,$9)`,
          [...args, outcome.actor, outcome.action, outcome.reason ?? null, outcome.decidedAt, outcome.channel]);
        return result;
      });
      if (answer.status === 'accepted' && answer.current) emitTelemetry('lead.approval.decision',
        { outcome: answer.current.action === 'approve' ? 'success' : 'rejected' }, undefined,
        JSON.stringify([run.executionId, toolPermissionGate, reply.revision, 1]));
      return answer;
    },
    async consume(run: RunIdentity, revision: string): Promise<'approved' | 'pending' | 'closed'> {
      const args = binding(run, revision);
      const updated = await pool.query(`UPDATE tool_permission_requests SET status = 'consumed'
        WHERE ${exact} AND status = 'approved' AND expires_at > clock_timestamp() AND live_until > clock_timestamp() AND ${notCancelled}`, args);
      if (updated.rowCount === 1) return 'approved';
      // Renew only a live pending lease: worker loss cannot be mistaken for a
      // new request. A stale lease never opens again even after DB recovery.
      const renewed = await pool.query(`UPDATE tool_permission_requests SET live_until = clock_timestamp() + interval '5 seconds'
          WHERE ${exact} AND status = 'pending' AND expires_at > clock_timestamp()
            AND live_until > clock_timestamp() AND ${notCancelled}`, args);
      // A concurrent answer between the two writes is still consumable, but
      // only the same active holder can consume it on the next poll.
      if (renewed.rowCount === 1) return 'pending';
      const { rows: [row] } = await pool.query<{ status: string }>(
        `SELECT status FROM tool_permission_requests WHERE ${exact} AND expires_at > clock_timestamp()
          AND live_until > clock_timestamp() AND ${notCancelled}`, args);
      return row?.status === 'approved' ? 'pending' : 'closed';
    },
    async close(run: RunIdentity, revision: string) {
      await pool.query(`UPDATE tool_permission_requests SET status = 'closed'
        WHERE ${exact} AND status IN ('pending','approved')`, binding(run, revision));
    },
  };
}

export function createRunToolPermissionPolicy(pool: Pool | null, run: RunIdentity, step: number, raw = process.env.PC_ERWIN_TOOL_PERMISSION_RULES): ToolPermissionPolicy | undefined {
  if (!raw) return undefined;
  const rules = readToolPermissionRules(raw);
  const store = pool && toolPermissionStore(pool);
  return { rules, projectKey: projectKeyFromJiraKey(run.jiraKey), ask: async request => {
    if (!store || !request.isActive()) return false;
    const started = Date.now();
    let opened = false;
    try {
      opened = await store.open(run, step, request);
      if (!opened) return false;
      emitTelemetry('acp.tool.decision', { role: request.role, outcome: 'pending' });
      while (request.isActive() && Date.now() - started < leaseMs) {
        const state = await store.consume(run, request.revision);
        if (state === 'approved') return request.isActive();
        if (state === 'closed') return false;
        await delay(250);
      }
      return false;
    } finally { if (opened) await store.close(run, request.revision).catch(() => undefined); }
  } };
}
