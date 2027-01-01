import type { Pool } from 'pg';
import type { RunIdentity } from './contracts';
import {
  type AgentTaskJiraClient, type AgentTaskProposalStore, type AgentTaskProposalNotifier,
  pgAgentTaskProposalStore, processAgentTaskProposals, proposalFingerprint, readSourceAgentTaskProposal, AgentTaskJiraCreateNotDispatched,
} from './agent-task-proposals';
import { confirmedBuildPrerequisiteProposal } from './build-prerequisite';

export async function processConfirmedBuildPrerequisite(
  run: RunIdentity, fingerprint: string, supervisor: string,
  dependencies: { store: AgentTaskProposalStore; jira: AgentTaskJiraClient; notifier: AgentTaskProposalNotifier; projectKey: string },
) {
  const proposal = confirmedBuildPrerequisiteProposal(run, fingerprint);
  if (run.jiraKey.split('-')[0] !== dependencies.projectKey) throw new Error('Project tracker does not match source Task');
  if (!supervisor || supervisor.length > 128 || /[^A-Za-z0-9_.:@-]/.test(supervisor)) throw new Error('Missing valid supervisor');
  return processAgentTaskProposals(run, [proposal], {
    ...dependencies, supervisor, confirmedBuildPrerequisite: { projectKey: dependencies.projectKey },
  });
}

/** Check cancellation before invoking any operation. */
export function cancellationAwarePrerequisiteJira(jira: AgentTaskJiraClient, signal?: AbortSignal): AgentTaskJiraClient {
  return {
    async searchSimilar(input) { signal?.throwIfAborted(); return jira.searchSimilar(input); },
    async createProposal(input) {
      // Distinguish only this exact no-dispatch boundary. Once invoked, any
      // cancellation or ambiguous failure must remain create-uncertain.
      if (signal?.aborted) throw new AgentTaskJiraCreateNotDispatched();
      return jira.createProposal(input);
    },
    async ensureProposalState(key, enforceInactive) { signal?.throwIfAborted(); return jira.ensureProposalState(key, enforceInactive); },
  };
}

/**
 * The session lock protects source-level dedupe across different Runs and workers.
 * Writes deliberately autocommit before remote create; a lost connection or
 * acknowledgement leaves create-uncertain persisted, not an automatic re-create.
 */
export async function submitConfirmedBuildPrerequisite(
  pool: Pool, run: RunIdentity, fingerprint: string, supervisor: string,
  jira: AgentTaskJiraClient, projectKey: string, signal?: AbortSignal,
) {
  const proposal = confirmedBuildPrerequisiteProposal(run, fingerprint);
  const key = proposalFingerprint(proposal);
  const lockKey = 'build-prerequisite:' + run.jiraKey + ':' + key;
  const client = await pool.connect();
  let unlocked = false;
  try {
    signal?.throwIfAborted();
    await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lockKey]);
    signal?.throwIfAborted();
    const store = pgAgentTaskProposalStore(client);
    return await processConfirmedBuildPrerequisite(run, fingerprint, supervisor, {
      projectKey,
      jira: cancellationAwarePrerequisiteJira(jira, signal),
      store: {
        ...store,
        async read(identity, found) {
          return await readSourceAgentTaskProposal(client, identity, found);
        },
      },
      notifier: {
        // Private pending outbox only. No new network sender is installed.
        async notify({ taskKey }) {
          await client.query(
            `INSERT INTO build_prerequisite_notifications
              (source_jira_key, fingerprint, source_run, workflow_id, execution_id, proposal_jira_key, supervisor)
             VALUES ($1,$2,$3,$4,$5,$6,$7)
             ON CONFLICT (source_jira_key, fingerprint) DO NOTHING`,
            [run.jiraKey, key, run.run, run.workflowId, run.executionId, taskKey, supervisor],
          );
        },
      },
    });
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey]);
      unlocked = true;
    } finally {
      client.release(!unlocked);
    }
  }
}
