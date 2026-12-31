import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { steps, type RunIdentity, type Step } from './contracts';

export type TrackerProvider = 'jira' | 'github';
export interface TaskReference {
  projectKey: string;
  tracker: TrackerProvider;
  reference: string;
}
export interface StableTask extends TaskReference {
  taskId: string;
  externalId: string | null;
}

/** Stable identity is independent of Run, repository name and presentation URL. */
export function trackerProposalIdentity(taskId: string, fingerprint: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(taskId) || !/^[a-f0-9]{64}$/.test(fingerprint)) throw new Error('Invalid proposal identity');
  return createHash('sha256').update(JSON.stringify([taskId, fingerprint])).digest('hex');
}

export function jiraTaskReference(reference: string): TaskReference {
  const match = /^([A-Z][A-Z0-9_]+)-[1-9][0-9]*$/.exec(reference);
  if (!match || reference.length > 64) throw new Error('Invalid Jira Task reference');
  return { projectKey: match[1], tracker: 'jira', reference };
}

export function pgTaskIdentityStore(pool: Pick<Pool, 'query'>) {
  return {
    async ensure(ref: TaskReference, externalId?: string): Promise<StableTask> {
      if (!/^[A-Z][A-Z0-9_]{1,62}$/.test(ref.projectKey) || !['jira', 'github'].includes(ref.tracker)
        || !/^[A-Za-z0-9_.:/#-]{1,200}$/.test(ref.reference)
        || (ref.tracker === 'jira' && jiraTaskReference(ref.reference).projectKey !== ref.projectKey)
        || (externalId !== undefined && !/^[A-Za-z0-9_-]{1,100}$/.test(externalId))) {
        throw new Error('Invalid Task identity observation');
      }
      // An insert can race on either the reference index or immutable-ID
      // index. DO NOTHING covers both; the following conditional UPDATE
      // serializes on the existing reference row and rechecks identity after
      // any concurrent change. A different reference with the same immutable
      // external ID remains a conflict, not a silent rebind.
      const values = [ref.projectKey, ref.tracker, ref.reference, externalId ?? null];
      await pool.query(
        `INSERT INTO task_tracker_identities(project_key, tracker, reference, external_id, external_bound_at)
         VALUES ($1,$2,$3,$4,CASE WHEN $4::text IS NOT NULL THEN clock_timestamp() END)
         ON CONFLICT DO NOTHING`, values);
      const { rows } = await pool.query<{ taskId: string; externalId: string | null }>(
        `UPDATE task_tracker_identities
         SET external_id=COALESCE(external_id,$4),
             external_bound_at=COALESCE(external_bound_at,CASE WHEN $4::text IS NOT NULL THEN clock_timestamp() END)
         WHERE project_key=$1 AND tracker=$2 AND reference=$3
           AND (external_id IS NULL OR $4::text IS NULL OR external_id=$4)
         RETURNING task_id AS "taskId", external_id AS "externalId"`, values).catch((error: unknown) => {
        if ((error as {code?: string})?.code === '23505') {
          throw new Error('Tracker Task identity changed; operator reconciliation required');
        }
        throw error;
      });
      if (!rows[0]) throw new Error('Tracker Task identity changed; operator reconciliation required');
      return { ...ref, ...rows[0] };
    },
    async find(ref: TaskReference): Promise<StableTask | null> {
      const { rows } = await pool.query<{ taskId: string; externalId: string | null }>(
        `SELECT task_id AS "taskId", external_id AS "externalId" FROM task_tracker_identities
         WHERE project_key=$1 AND tracker=$2 AND reference=$3`, [ref.projectKey, ref.tracker, ref.reference]);
      return rows[0] ? { ...ref, ...rows[0] } : null;
    },
  };
}

export type TrackerRequest = <T = unknown>(path: string, method?: string, body?: unknown, allowMissing?: boolean) => Promise<T>;
export interface TrackerComment { id: string; properties?: { key: string; value: unknown }[] }
export interface TrackerCommentClient {
  listComments(reference: string): Promise<TrackerComment[]>;
  appendComment(reference: string, body: unknown): Promise<unknown>;
}
export interface IssueTracker extends TrackerCommentClient {
  readonly provider: TrackerProvider;
  read<T>(reference: string, fieldsQuery?: string, allowMissing?: boolean): Promise<T>;
  edit(reference: string, fields: Record<string, unknown>): Promise<unknown>;
  transitions<T>(reference: string): Promise<T>;
  transition(reference: string, id: string): Promise<unknown>;
  changelog<T>(reference: string, query: string, allowMissing?: boolean): Promise<T>;
  issueRequest(reference: string): TrackerRequest;
  search<T>(query: string): Promise<T>;
}
export function jiraIssuePath(reference: string): string {
  return '/rest/api/3/issue/' + encodeURIComponent(reference);
}

/** Common tracker boundary. Jira-specific wire shapes stay inside this adapter. */
export function jiraIssueTracker(request: TrackerRequest): IssueTracker {
  const issueRequest = (ref: string): TrackerRequest => (path, method, body, allowMissing) =>
    request(jiraIssuePath(ref) + path, method, body, allowMissing);
  return {
    provider: 'jira',
    issueRequest,
    read: (ref, query = '', allowMissing = false) => issueRequest(ref)(query, 'GET', undefined, allowMissing),
    edit: (ref, fields) => issueRequest(ref)('', 'PUT', { fields }),
    transitions: ref => issueRequest(ref)('/transitions'),
    transition: (ref, id) => issueRequest(ref)('/transitions', 'POST', { transition: { id } }),
    changelog: (ref, query, allowMissing = false) => issueRequest(ref)('/changelog' + query, 'GET', undefined, allowMissing),
    search: query => request('/rest/api/3/search/jql?' + query),
    async listComments(ref) {
      const comments: TrackerComment[] = [];
      for (let startAt = 0; ;) {
        const page = await issueRequest(ref)<{ total: number; comments: TrackerComment[] }>(
          `/comment?expand=properties&maxResults=100&startAt=${startAt}`);
        if (!Array.isArray(page.comments) || !Number.isSafeInteger(page.total) || page.total < 0) throw new Error('Invalid tracker comment page');
        comments.push(...page.comments);
        startAt += page.comments.length;
        if (startAt >= page.total) return comments;
        if (!page.comments.length) throw new Error('Tracker comment listing did not return every page');
      }
    },
    appendComment: (ref, body) => issueRequest(ref)('/comment', 'POST', body),
  };
}

export const trackerCommentProperty = 'pc-erwin-step-v1';
export interface TrackerStepEvidence { stepNumber: number; step: Step; outcome: string }
export interface TrackerStepCommentStore {
  reserve(run: RunIdentity, step: number): Promise<boolean>;
  release(run: RunIdentity, step: number): Promise<void>;
  delivered(run: RunIdentity, step: number): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}
export async function syncTrackerStepComments(input: {
  tracker: TrackerCommentClient; store: TrackerStepCommentStore; run: RunIdentity; taskId: string;
  evidence: TrackerStepEvidence[]; historyUrl: string; verifyOwnership: () => Promise<boolean>;
  knownNotSent?: (error: unknown) => boolean;
}) {
  const { tracker, store, run, taskId, evidence, historyUrl, verifyOwnership } = input;
  if (!evidence.length || !await verifyOwnership()) return;
  const comments = await tracker.listComments(run.jiraKey);
  const seen = new Set<number>();
  for (const event of evidence) {
    const step = event.stepNumber;
    if (steps[step - 1] !== event.step || seen.has(step)) continue;
    seen.add(step);
    const found = comments.some(comment => comment.properties?.some(({ key, value }) =>
      isRecord(value) && value.workflowId === run.workflowId
      && ((step === 1 && key === 'pc-erwin-run')
        || (key === trackerCommentProperty && value.taskId === taskId && value.run === run.run
          && value.executionId === run.executionId && value.stepNumber === step))));
    if (found) {
      await store.delivered(run, step);
      continue;
    }
    if (!await verifyOwnership()) return;
    if (!await store.reserve(run, step)) continue; // unresolved means reconciliation only
    try {
      if (!await verifyOwnership()) {
        await store.release(run, step); // no POST was attempted
        return;
      }
    } catch (error) {
      await store.release(run, step);
      throw error;
    }
    try {
      // A neutral reached-step record is immutable; later outcomes are in durable
      // Run evidence and the existing final report. Never copy model text or secrets.
      await tracker.appendComment(run.jiraKey, {
        body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [
          { type: 'text', text: `Erwin Run ${run.run} | step ${step}: ${event.step} | Run evidence recorded. ` },
          { type: 'text', text: 'Lead Run history', marks: [{ type: 'link', attrs: { href: historyUrl } }] },
        ] }] },
        properties: [{ key: trackerCommentProperty, value: { taskId, run: run.run, workflowId: run.workflowId,
          executionId: run.executionId, stepNumber: step } }],
      });
    } catch (error) {
      if (input.knownNotSent?.(error)) await store.release(run, step);
      throw error;
    }
    await store.delivered(run, step);
  }
}

export function pgTrackerStepCommentStore(pool: Pick<Pool,'query'>, taskId: string): TrackerStepCommentStore {
  const key = (run: RunIdentity, step: number) => [taskId, run.run, run.workflowId, run.executionId, step];
  return {
    async reserve(run, step) {
      const result = await pool.query(
        `WITH intake_claim AS (
          UPDATE jira_runs SET comment_reserved=true WHERE $5::integer=1 AND jira_key=$6 AND run=$2
            AND execution_id=$4 AND NOT comment_reserved RETURNING 1
        )
        INSERT INTO task_tracker_step_comments(task_id, run, workflow_id, execution_id, step_number)
          SELECT $1::uuid,$2::integer,$3::text,$4::uuid,$5::smallint WHERE $5::integer<>1 OR EXISTS (SELECT 1 FROM intake_claim)
            OR NOT EXISTS (SELECT 1 FROM jira_runs WHERE jira_key=$6 AND run=$2 AND execution_id=$4)
          ON CONFLICT DO NOTHING`, [...key(run, step),run.jiraKey]);
      return result.rowCount === 1;
    },
    async release(run, step) {
      await pool.query(`WITH released AS (
        DELETE FROM task_tracker_step_comments WHERE task_id=$1 AND run=$2 AND workflow_id=$3
          AND execution_id=$4 AND step_number=$5 AND delivered_at IS NULL RETURNING 1)
        UPDATE jira_runs SET comment_reserved=false WHERE $5::integer=1 AND jira_key=$6 AND run=$2
          AND execution_id=$4 AND EXISTS (SELECT 1 FROM released)`, [...key(run, step),run.jiraKey]);
    },
    async delivered(run, step) {
      await pool.query(`INSERT INTO task_tracker_step_comments(task_id, run, workflow_id, execution_id, step_number, delivered_at)
        VALUES ($1,$2,$3,$4,$5,clock_timestamp()) ON CONFLICT (task_id,run,workflow_id,execution_id,step_number) DO UPDATE
        SET delivered_at=COALESCE(task_tracker_step_comments.delivered_at, EXCLUDED.delivered_at)`, key(run, step));
    },
  };
}
