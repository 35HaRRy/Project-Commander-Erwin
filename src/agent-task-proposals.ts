import { createHash } from 'node:crypto';
import type { RunIdentity, RunKey } from './contracts';
import type { Pool, PoolClient } from 'pg';
import { jiraTaskReference, pgTaskIdentityStore, trackerProposalIdentity } from './task-tracker';


export class UncertainAgentTaskJiraError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UncertainAgentTaskJiraError';
  }
}

/** Only an explicit tracker rejection proves the create did not happen. */
export class RejectedAgentTaskCreateError extends Error {}
export const creatableAgentTaskKinds = [
  'unrelated-finding',
  'split',
  'prerequisite',
  'review-follow-up',
] as const;

export const keptInRunAgentTaskKinds = [
  'rejection',
  'in-scope-work',
  'budget-extension',
] as const;

export type CreatableAgentTaskKind = (typeof creatableAgentTaskKinds)[number];
export type KeptInRunAgentTaskKind = (typeof keptInRunAgentTaskKinds)[number];
export type AgentTaskProposalKind = CreatableAgentTaskKind | KeptInRunAgentTaskKind;

export interface AgentTaskProposalInput {
  kind: AgentTaskProposalKind;
  title: string;
  summary: string;
  evidenceUrl?: string;
}

export type AgentTaskProposalStatus = 'kept-in-run' | 'existing' | 'created' | 'create-uncertain' | 'create-rejected';

export interface AgentTaskProposalRecord {
  jiraKey: string;
  run: number;
  workflowId: string;
  executionId: string;
  fingerprint: string;
  kind: AgentTaskProposalKind;
  title: string;
  summary: string;
  status: AgentTaskProposalStatus;
  createdTaskKey: string | null;
  detail: string;
  slackNotifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentTaskProposalStore {
  read(run: RunKey, fingerprint: string): Promise<AgentTaskProposalRecord | null>;
  save(record: Omit<AgentTaskProposalRecord, 'createdAt' | 'updatedAt'>): Promise<AgentTaskProposalRecord>;
  list(run: RunKey): Promise<AgentTaskProposalRecord[]>;
  readPrior?(run: RunKey, fingerprint: string): Promise<AgentTaskProposalRecord | null>;
  withProposalIdentity?<T>(run: RunKey, fingerprint: string, work: (scoped: AgentTaskProposalStore) => Promise<T>): Promise<T>;
}

export interface SimilarAgentTask {
  key: string;
  title: string;
  status: string;
  labels: string[];
  url?: string;
}

export interface TrackerProposalClient {
  searchSimilar(input: { fingerprint: string; title: string }): Promise<SimilarAgentTask[]>;
  createProposal(input: {
    fingerprint: string;
    title: string;
    summary: string;
    evidenceUrl?: string;
    labels: string[];
  }): Promise<{ key: string; url?: string }>;
  ensureProposalState(key: string, enforceInactive?: boolean): Promise<{ status: string; labels: string[]; url?: string }>;
}

/** Jira is the first tracker implementation; GitHub can implement the same contract. */
export type AgentTaskJiraClient = TrackerProposalClient;

export interface AgentTaskProposalNotifier {
  notify(input: {
    run: RunIdentity;
    proposal: AgentTaskProposalInput;
    taskKey: string;
    taskUrl?: string;
    supervisor: string;
  }): Promise<void>;
}

export interface AgentTaskProposalDependencies {
  store: AgentTaskProposalStore;
  jira: AgentTaskJiraClient;
  notifier: AgentTaskProposalNotifier;
  supervisor: string;
  now?: () => Date;
  sleep?: (delayMs: number) => Promise<void>;
}

export function agentTaskIntakeEligible(task: { status: string; labels: readonly string[] }): boolean {
  return task.status === 'Ready' && !task.labels.includes('disengaged');
}

function normalizeText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

function similarTitle(first: string, second: string): boolean {
  if (normalizeText(first) === normalizeText(second)) return true;
  const tokens = (value: string) => new Set(normalizeText(value).match(/[a-z0-9]+/g) ?? []);
  const firstTokens = tokens(first);
  const secondTokens = tokens(second);
  const smaller = Math.min(firstTokens.size, secondTokens.size);
  if (smaller < 2) return false;
  const overlap = [...firstTokens].filter((token) => secondTokens.has(token)).length;
  return overlap / smaller >= 0.75;
}

function proposalFingerprint(input: AgentTaskProposalInput): string {
  return createHash('sha256')
    .update(`${input.kind}\n${normalizeText(input.title)}\n${normalizeText(input.summary)}`)
    .digest('hex');
}

function fingerprintLabel(fingerprint: string): string {
  return `pce-proposal-${fingerprint}`;
}

function defaultSleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, delayMs).unref();
  });
}

function copy<T>(value: T): T {
  return structuredClone(value);
}

export function inMemoryAgentTaskProposalStore(): AgentTaskProposalStore {
  const records = new Map<string, AgentTaskProposalRecord>();
  const key = (run: RunKey, fingerprint: string) => `${run.jiraKey}/${run.run}/${fingerprint}`;
  return {
    async read(run, fingerprint) {
      const record = records.get(key(run, fingerprint));
      return record ? copy(record) : null;
    },
    async readPrior(run, fingerprint) {
      const record = [...records.values()].filter(item => item.jiraKey === run.jiraKey
        && item.run !== run.run && item.fingerprint === fingerprint).sort((a,b) => b.run-a.run)[0];
      return record ? copy(record) : null;
    },
    async save(input) {
      const recordKey = key(input, input.fingerprint);
      const existing = records.get(recordKey);
      const now = new Date().toISOString();
      const record = {
        ...copy(input),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      } satisfies AgentTaskProposalRecord;
      records.set(recordKey, copy(record));
      return copy(record);
    },
    async list(run) {
      return [...records.values()]
        .filter((record) => record.jiraKey === run.jiraKey && record.run === run.run)
        .map(copy);
    },
  };
}

function baseRecord(
  run: RunIdentity,
  input: AgentTaskProposalInput,
  status: AgentTaskProposalStatus,
  detail: string,
): Omit<AgentTaskProposalRecord, 'createdAt' | 'updatedAt'> {
  return {
    jiraKey: run.jiraKey,
    run: run.run,
    workflowId: run.workflowId,
    executionId: run.executionId,
    fingerprint: proposalFingerprint(input),
    kind: input.kind,
    title: input.title,
    summary: input.summary,
    status,
    createdTaskKey: null,
    detail,
    slackNotifiedAt: null,
  };
}

export async function processAgentTaskProposals(
  run: RunIdentity,
  proposals: readonly AgentTaskProposalInput[],
  dependencies: AgentTaskProposalDependencies,
): Promise<{ results: AgentTaskProposalRecord[] }> {
  const results: AgentTaskProposalRecord[] = [];
  for (const proposal of proposals) {
    if (dependencies.store.withProposalIdentity) {
      const nested = await dependencies.store.withProposalIdentity(run, proposalFingerprint(proposal), scoped =>
        processAgentTaskProposals(run, [proposal], {...dependencies, store: scoped}));
      results.push(...nested.results);
      continue;
    }
    if ((keptInRunAgentTaskKinds as readonly string[]).includes(proposal.kind)) {
      const record = await dependencies.store.save(baseRecord(
        run,
        proposal,
        'kept-in-run',
        `${proposal.kind} remains in the original Run; no follow-up Task was created`,
      ));
      results.push(record);
      continue;
    }
    const fingerprint = proposalFingerprint(proposal);
    const current = await dependencies.store.read(run, fingerprint);
    const prior = current && current.status !== 'create-rejected' ? current : await dependencies.store.readPrior?.(run, fingerprint) ?? current;
    if (prior?.status === 'existing' && prior.createdTaskKey && prior.detail.startsWith('Similar existing Task ')) {
      results.push(current ?? await dependencies.store.save({
        ...baseRecord(run, proposal, 'existing', prior.detail),
        createdTaskKey: prior.createdTaskKey, slackNotifiedAt: prior.slackNotifiedAt,
      }));
      continue;
    }
    let targetKey = prior?.createdTaskKey ?? null;
    let targetUrl: string | undefined;
    let newlyCreated = false;
    let status: 'existing' | 'created' = prior?.status === 'existing' ? 'existing' : 'created';
    if (!targetKey) {
      let similar: SimilarAgentTask[] = [];
      for (let attempt = 0;; attempt += 1) {
        similar = await dependencies.jira.searchSimilar({ fingerprint, title: proposal.title });
        const indexed = similar.some((task) => task.labels.includes(fingerprintLabel(fingerprint)));
        if (prior?.status !== 'create-uncertain' || indexed || attempt === 3) break;
        await (dependencies.sleep ?? defaultSleep)(500 * 2 ** attempt);
      }
      const fingerprintMatch = similar.find((task) => task.labels.includes(fingerprintLabel(fingerprint)));
      if (prior?.status === 'create-uncertain' && !fingerprintMatch) {
        throw new Error(`Jira has not indexed the uncertain proposal create for ${proposal.title}; retrying later avoids a duplicate Task`);
      }
      const titleMatch = similar.find((task) => similarTitle(task.title, proposal.title));
      if (!fingerprintMatch && titleMatch) {
        const record = await dependencies.store.save({
          ...baseRecord(
            run,
            proposal,
            'existing',
            `Similar existing Task ${titleMatch.key} already covers the finding; no follow-up Task was created`,
          ),
          fingerprint,
          createdTaskKey: titleMatch.key,
        });
        results.push(record);
        continue;
      }
      if (fingerprintMatch) {
        targetKey = fingerprintMatch.key;
        targetUrl = fingerprintMatch.url;
        status = prior?.status === 'create-uncertain' ? 'created' : 'existing';
      } else {
        // Commit the intent before POST. A process crash/lost acknowledgement
        // must be reconciled using the tracker fingerprint, not a second POST.
        await dependencies.store.save({
          ...baseRecord(run, proposal, 'create-uncertain', 'Proposal creation reserved; reconcile by fingerprint before retry'),
          fingerprint,
        });
        try {
          const created = await dependencies.jira.createProposal({
            fingerprint,
            title: proposal.title,
            summary: proposal.summary,
            ...(proposal.evidenceUrl ? { evidenceUrl: proposal.evidenceUrl } : {}),
            labels: ['disengaged', 'pc-erwin-proposal', fingerprintLabel(fingerprint)],
          });
          targetKey = created.key;
          targetUrl = created.url;
          status = 'created';
          newlyCreated = true;
        } catch (error) {
          if (error instanceof RejectedAgentTaskCreateError) {
            await dependencies.store.save(baseRecord(run, proposal, 'create-rejected', 'Tracker explicitly rejected proposal creation; safe to reconcile and retry'));
          } else if (error instanceof UncertainAgentTaskJiraError) {
            await dependencies.store.save({
              ...baseRecord(run, proposal, 'create-uncertain', `Jira create response was uncertain for ${proposal.title}; retry reconciles by fingerprint`),
              fingerprint,
            });
          }
          throw error;
        }
      }
    }
    const state = await dependencies.jira.ensureProposalState(targetKey, newlyCreated || !prior || prior.run === run.run || prior.status === 'create-uncertain');
    const inactive = state.status === 'Awaiting Human' && state.labels.includes('disengaged');
    if (!inactive) {
      const activated = await dependencies.store.save({
        ...baseRecord(
          run,
          proposal,
          status,
          `Follow-up Task ${targetKey} is already activated or otherwise outside the inactive proposal state; it was not changed`,
        ),
        fingerprint,
        createdTaskKey: targetKey,
        slackNotifiedAt: prior?.slackNotifiedAt ?? null,
      });
      results.push(activated);
      continue;
    }
    const detail = `Follow-up Task ${targetKey} is Awaiting Human with disengaged; human activation requires removing the label and moving it to Ready`;
    let record = await dependencies.store.save({
      ...baseRecord(run, proposal, status, detail),
      fingerprint,
      createdTaskKey: targetKey,
      slackNotifiedAt: prior?.slackNotifiedAt ?? null,
    });
    if (!record.slackNotifiedAt) {
      await dependencies.notifier.notify({
        run,
        proposal,
        taskKey: targetKey,
        ...(targetUrl ?? state.url ? { taskUrl: targetUrl ?? state.url } : {}),
        supervisor: dependencies.supervisor,
      });
      record = await dependencies.store.save({
        ...record,
        slackNotifiedAt: (dependencies.now?.() ?? new Date()).toISOString(),
      });
    }
    results.push(record);
  }
  return { results };
}

interface JiraIssueResponse {
  key?: string;
  fields?: {
    summary?: string;
    status?: { name?: string };
    labels?: unknown;
  };
}

function jiraAdfText(text: string) {
  return {
    type: 'doc',
    version: 1,
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  };
}

export function createJiraAgentTaskClient(config: {
  baseUrl: string;
  projectKey: string;
  authorization: string;
  runField: string;
  cloudId?: string;
  send?: typeof fetch;
}): AgentTaskJiraClient {
  const base = URL.parse(config.baseUrl);
  const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(base?.hostname ?? '');
  if (!base || (base.protocol !== 'https:' && !(base.protocol === 'http:' && loopback)) || base.username || base.password || base.search || base.hash) {
    throw new Error('Jira baseUrl must be an HTTPS URL, or loopback HTTP for local fixtures, without credentials, query or fragment.');
  }
  if (!/^[A-Z][A-Z0-9_]+$/.test(config.projectKey)) throw new Error('Jira projectKey is invalid.');
  if (!/^customfield_[1-9][0-9]*$/.test(config.runField)) throw new Error('Jira runField must be a Jira custom field id.');
  const jiraBase = base;
  const root = (config.cloudId
    ? `https://api.atlassian.com/ex/jira/${config.cloudId}`
    : jiraBase.href.replace(/\/+$/, ''));
  const send = config.send ?? fetch;

  async function request<T = unknown>(path: string, method = 'GET', body?: unknown, uncertainWrite = false): Promise<T> {
    let response: Response;
    try {
      response = await send(`${root}${path}`, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
        headers: {
          Authorization: config.authorization,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      if (uncertainWrite) {
        const code = (error as {cause?: {code?:string}} | null)?.cause?.code;
        if (code && ['ECONNREFUSED','ENOTFOUND','EAI_AGAIN'].includes(code)) {
          throw new RejectedAgentTaskCreateError('Jira proposal create failed before connecting');
        }
        throw new UncertainAgentTaskJiraError(`Jira create response was not received: ${error instanceof Error ? error.message : String(error)}`);
      }
      throw error;
    }
    if (!response.ok) {
      const message = `Jira request failed (HTTP ${response.status})`;
      if (uncertainWrite && (response.status === 408 || response.status >= 500)) {
        throw new UncertainAgentTaskJiraError(message);
      }
      if (uncertainWrite && response.status >= 400 && response.status < 500) throw new RejectedAgentTaskCreateError(message);
      throw new Error(message);
    }
    if (response.status === 204 || method !== 'GET' && method !== 'POST') return undefined as T;
    const text = await response.text();
    return (text ? JSON.parse(text) : {}) as T;
  }

  function issueUrl(key: string) {
    return `${jiraBase.href.replace(/\/+$/, '')}/browse/${encodeURIComponent(key)}`;
  }

  function similarTask(issue: JiraIssueResponse): SimilarAgentTask | null {
    if (!issue.key || !issue.fields?.summary || !issue.fields.status?.name || !Array.isArray(issue.fields.labels)) return null;
    return {
      key: issue.key,
      title: issue.fields.summary,
      status: issue.fields.status.name,
      labels: issue.fields.labels.filter((label): label is string => typeof label === 'string'),
      url: issueUrl(issue.key),
    };
  }

  return {
    async searchSimilar({ fingerprint, title }) {
      const label = fingerprintLabel(fingerprint);
      const escapedTitle = title.replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
      const jql = `project = "${config.projectKey}" AND (labels = "${label}" OR summary ~ "${escapedTitle}")`;
      const query = new URLSearchParams({
        jql,
        maxResults: '20',
        fields: 'summary,status,labels',
      });
      const result = await request<{ issues?: JiraIssueResponse[] }>(`/rest/api/3/search/jql?${query}`);
      return (result.issues ?? []).map(similarTask).filter((task): task is SimilarAgentTask => task !== null);
    },
    async createProposal(input) {
      const marker = `pc-erwin-proposal-fingerprint: ${input.fingerprint}`;
      const evidence = input.evidenceUrl ? `\nEvidence: ${input.evidenceUrl}` : '';
      const created = await request<{ key?: string }>('/rest/api/3/issue', 'POST', {
        fields: {
          project: { key: config.projectKey },
          issuetype: { name: 'Task' },
          summary: input.title.slice(0, 255),
          labels: input.labels,
          [config.runField]: 1,
          description: jiraAdfText([
            marker,
            input.summary,
            evidence,
            'Created by PC Erwin as an inactive agent-created Task proposal.',
            'Human activation: remove the disengaged label, then move this Task to Ready.',
          ].filter(Boolean).join('\n')),
        },
      }, true);
      if (!created.key) throw new Error('Jira did not return the created proposal Task key.');
      return { key: created.key, url: issueUrl(created.key) };
    },
    async ensureProposalState(key, enforceInactive = true) {
      const read = async () => {
        const issue = await request<JiraIssueResponse>(`/rest/api/3/issue/${encodeURIComponent(key)}?fields=status,labels`);
        const labels = Array.isArray(issue.fields?.labels)
          ? issue.fields.labels.filter((label): label is string => typeof label === 'string')
          : [];
        return { status: issue.fields?.status?.name ?? '', labels };
      };
      let state = await read();
      const activatedStatuses = new Set(['In Progress', 'Waiting', 'Blocked', 'Done', 'Cancelled', 'Failed']);
      if (enforceInactive && state.status !== 'Awaiting Human' && state.labels.includes('disengaged') && !activatedStatuses.has(state.status)) {
        const transitions = await request<{ transitions?: { id: string; to?: { name?: string } }[] }>(
          `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`,
        );
        const target = transitions.transitions?.find((transition) => transition.to?.name === 'Awaiting Human');
        if (!target) throw new Error(`Jira has no available transition to Awaiting Human for ${key}`);
        await request(`/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, 'POST', { transition: { id: target.id } });
        state = { ...state, status: 'Awaiting Human' };
      }
      return { ...state, url: issueUrl(key) };
    },
  };
}

export { reviewFollowUpProposals } from './agent-task-proposal-review';

interface AgentTaskProposalRow {
  workflow_id: string;
  execution_id: string;
  fingerprint: string;
  kind: AgentTaskProposalKind;
  title: string;
  summary: string;
  status: AgentTaskProposalStatus;
  created_task_key: string | null;
  detail: string;
  slack_notified_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function proposalIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function proposalRowToRecord(row: AgentTaskProposalRow, run: RunKey): AgentTaskProposalRecord {
  return {
    jiraKey: run.jiraKey,
    run: run.run,
    workflowId: row.workflow_id,
    executionId: row.execution_id,
    fingerprint: row.fingerprint,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    status: row.status,
    createdTaskKey: row.created_task_key,
    detail: row.detail,
    slackNotifiedAt: row.slack_notified_at ? proposalIso(row.slack_notified_at) : null,
    createdAt: proposalIso(row.created_at),
    updatedAt: proposalIso(row.updated_at),
  };
}

const proposalColumns = `workflow_id, execution_id, fingerprint, kind, title, summary, status,
  created_task_key, detail, slack_notified_at, created_at, updated_at`;

export function pgAgentTaskProposalStore(pool: {
  query<T = unknown>(text: string, values?: unknown[]): Promise<{ rows: T[] }>;
  connect?: unknown;
  release?: unknown;
}, stable = typeof pool.connect === 'function' && typeof pool.release !== 'function'): AgentTaskProposalStore {
  return {
    ...(stable ? {async readPrior(run: RunKey, fingerprint: string) {
      const ref = jiraTaskReference(run.jiraKey);
      const { rows } = await pool.query<AgentTaskProposalRow & {run: number}>(
        `SELECT ${proposalColumns}, run FROM agent_task_proposals
         WHERE jira_key=$1 AND run<>$2 AND fingerprint=$3 AND EXISTS (
           SELECT 1 FROM task_tracker_identities WHERE project_key=$4 AND tracker='jira' AND reference=$1)
         ORDER BY run DESC LIMIT 1`, [run.jiraKey, run.run, fingerprint, ref.projectKey]);
      return rows[0] ? proposalRowToRecord(rows[0], {...run, run: rows[0].run}) : null;
    }} : {}),
    ...(typeof pool.connect === 'function' && typeof pool.release !== 'function' ? {async withProposalIdentity<T>(run: RunKey, fingerprint: string, work: (scoped: AgentTaskProposalStore) => Promise<T>) {
      const client: PoolClient = await (pool as unknown as Pool).connect();
      let lock: string | undefined;
      let acquired = false;
      try {
        const {taskId} = await pgTaskIdentityStore(client).ensure(jiraTaskReference(run.jiraKey));
        lock = 'tracker-proposal:' + trackerProposalIdentity(taskId, fingerprint);
        await client.query('SELECT pg_advisory_lock(hashtext($1))', [lock]);
        acquired = true;
        return await work(pgAgentTaskProposalStore(client, true));
      } finally {
        let discard = !acquired;
        if (acquired) {
          try {
            const {rows} = await client.query<{unlocked:boolean}>('SELECT pg_advisory_unlock(hashtext($1)) AS unlocked', [lock]);
            discard = rows[0]?.unlocked !== true;
          } catch { discard = true; }
        }
        client.release(discard);
      }
    }} : {}),
    async read(run, fingerprint) {
      const { rows } = await pool.query<AgentTaskProposalRow>(
        `SELECT ${proposalColumns} FROM agent_task_proposals WHERE jira_key = $1 AND run = $2 AND fingerprint = $3`,
        [run.jiraKey, run.run, fingerprint],
      );
      return rows[0] ? proposalRowToRecord(rows[0], run) : null;
    },
    async save(record) {
      const { rows } = await pool.query<AgentTaskProposalRow>(
        `INSERT INTO agent_task_proposals
          (jira_key, run, fingerprint, workflow_id, execution_id, kind, title, summary, status,
           created_task_key, detail, slack_notified_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (jira_key, run, fingerprint) DO UPDATE SET
           workflow_id = EXCLUDED.workflow_id,
           execution_id = EXCLUDED.execution_id,
           kind = EXCLUDED.kind,
           title = EXCLUDED.title,
           summary = EXCLUDED.summary,
           status = EXCLUDED.status,
           created_task_key = EXCLUDED.created_task_key,
           detail = EXCLUDED.detail,
           slack_notified_at = EXCLUDED.slack_notified_at,
           updated_at = clock_timestamp()
         RETURNING ${proposalColumns}`,
        [
          record.jiraKey, record.run, record.fingerprint, record.workflowId, record.executionId,
          record.kind, record.title, record.summary, record.status,
          record.createdTaskKey, record.detail, record.slackNotifiedAt,
        ],
      );
      return proposalRowToRecord(rows[0], record);
    },
    async list(run) {
      const { rows } = await pool.query<AgentTaskProposalRow>(
        `SELECT ${proposalColumns} FROM agent_task_proposals WHERE jira_key = $1 AND run = $2 ORDER BY created_at, fingerprint`,
        [run.jiraKey, run.run],
      );
      return rows.map((row) => proposalRowToRecord(row, run));
    },
  };
}

export function createAgentTaskProposalNotifier(
  config: { url: string; token: string },
  send = fetch,
): AgentTaskProposalNotifier {
  const url = URL.parse(config.url);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Agent Task proposal Slack delivery requires an HTTP(S) n8n URL without credentials, query or fragment.');
  }
  return {
    async notify({ run, proposal, taskKey, taskUrl, supervisor }) {
      const text = `${run.jiraKey} Run ${run.run} proposed follow-up Task ${taskKey}: ${proposal.title}. `
        + `It is Awaiting Human with the disengaged label. To activate it, remove the disengaged label and move it to Ready.`;
      const response = await send(url.href, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
        headers: {
          authorization: `Bearer ${config.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          recipient: supervisor,
          message: {
            text: `${text}${taskUrl ? ` | Task: ${taskUrl}` : ''}`,
            mrkdwn: false,
            unfurl_links: false,
            unfurl_media: false,
            blocks: [
              { type: 'section', text: { type: 'plain_text', text } },
              ...(taskUrl ? [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [
                { type: 'link', url: taskUrl, text: `Open ${taskKey}` },
              ] }] }] : []),
              { type: 'section', text: { type: 'plain_text', text: proposal.summary.slice(0, 2_000) } },
            ],
          },
        }),
      });
      if (!response.ok) throw new Error(`n8n Slack proposal notification failed (HTTP ${response.status})`);
    },
  };
}
