import { createHash } from 'node:crypto';
import type { RunKey, SimulatedTaskInput } from './contracts';
import type { PostMergeDeployment } from './post-merge';

export type DeploymentRunStatus =
  | 'skipped'
  | 'deploying'
  | 'deployed'
  | 'succeeded'
  | 'rollback-proposed'
  | 'rolling-back'
  | 'rolled-back'
  | 'rollback-failed'
  | 'intervention-required';

export interface ProjectDeployConfig {
  enabled: boolean;
  target: string | null;
}

export interface DeployEligibility {
  shouldDeploy: boolean;
  target: string | null;
  reason: string;
}

export interface DeploymentExecutionResult {
  deploymentId: string;
  status: 'succeeded' | 'failed';
  target: string;
  revision: string;
  previousRevision: string | null;
  url: string | null;
  detail: string;
  deployedAt: string;
}

export interface SmokeCheckResult {
  status: 'passed' | 'failed';
  phase: 'post-deploy' | 'post-rollback';
  target: string;
  revision: string | null;
  url: string | null;
  httpStatus: number | null;
  detail: string;
  checkedAt: string;
}

export interface RollbackProposal {
  revision: string;
  target: string;
  failedRevision: string;
  rollbackToRevision: string | null;
  reason: string;
  evidenceUrl: string;
  proposedAt: string;
}

export interface RollbackDecisionRecord {
  action: 'approve' | 'reject';
  actor: string;
  reason?: string;
  decidedAt: string;
}

export interface RollbackExecutionResult {
  rollbackId: string;
  idempotencyKey: string;
  status: 'succeeded' | 'failed';
  target: string;
  restoredRevision: string | null;
  url: string | null;
  detail: string;
  executedAt: string;
}

export interface DeploymentRunRecord {
  jiraKey: string;
  run: number;
  workflowId: string;
  executionId: string;
  status: DeploymentRunStatus;
  deployRequired: boolean;
  target: string | null;
  mergeCommitSha: string | null;
  idempotencyKey: string | null;
  deployment: DeploymentExecutionResult | null;
  smokeCheck: SmokeCheckResult | null;
  rollbackProposal: RollbackProposal | null;
  rollbackDecision: RollbackDecisionRecord | null;
  rollbackExecution: RollbackExecutionResult | null;
  recoveryCheck: SmokeCheckResult | null;
  interventionRequired: boolean;
  interventionDetail: string | null;
  detail: string;
  createdAt: string;
  updatedAt: string;
}

export interface DeploymentProvider {
  deploy(input: {
    run: RunKey;
    target: string;
    revision: string;
    idempotencyKey: string;
  }): Promise<DeploymentExecutionResult>;
  runSmokeCheck(input: {
    run: RunKey;
    target: string;
    revision: string | null;
    phase: 'post-deploy' | 'post-rollback';
  }): Promise<SmokeCheckResult>;
  rollback(input: {
    run: RunKey;
    target: string;
    failedRevision: string;
    rollbackToRevision: string | null;
    idempotencyKey: string;
    approvedBy: string;
  }): Promise<RollbackExecutionResult>;
}

export type DeploymentFetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

export interface HttpDeploymentProviderConfig {
  deployUrl: string;
  smokeUrl: string;
  rollbackUrl: string;
  token?: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function hasDeployLabel(task?: Pick<SimulatedTaskInput, 'labels'>): boolean {
  return task?.labels?.some((label) => label.trim().toLowerCase() === 'deploy') === true;
}

export function evaluateDeployEligibility(
  task?: Pick<SimulatedTaskInput, 'labels'>,
  projectDeploy?: ProjectDeployConfig | null,
): DeployEligibility {
  if (!hasDeployLabel(task)) {
    return {
      shouldDeploy: false,
      target: null,
      reason: 'No deploy label; deployment is not required',
    };
  }
  const target = projectDeploy?.enabled === true ? text(projectDeploy.target) : null;
  if (!target) {
    return {
      shouldDeploy: false,
      target: null,
      reason: 'Task carries the deploy label, but no deployment target is configured; deployment skipped',
    };
  }
  if (target.length > 200) {
    throw new Error('Deployment target must be 200 characters or fewer.');
  }
  return {
    shouldDeploy: true,
    target,
    reason: `Task carries the deploy label and target ${target} is configured`,
  };
}

export function deploymentIdempotencyKey(run: RunKey, target: string, mergeCommitSha: string): string {
  const normalizedTarget = target.trim().toLowerCase();
  const normalizedSha = mergeCommitSha.trim().toLowerCase();
  const digest = createHash('sha256')
    .update(`deploy:${run.jiraKey}:${run.run}:${normalizedTarget}:${normalizedSha}`)
    .digest('hex')
    .slice(0, 24);
  return `deploy:${run.jiraKey}:${run.run}:${digest}`;
}

export function rollbackIdempotencyKey(run: RunKey, target: string, rollbackToRevision: string | null): string {
  const normalizedTarget = target.trim().toLowerCase();
  const normalizedRevision = rollbackToRevision ? rollbackToRevision.trim().toLowerCase() : 'previous';
  const digest = createHash('sha256')
    .update(`rollback:${run.jiraKey}:${run.run}:${normalizedTarget}:${normalizedRevision}`)
    .digest('hex')
    .slice(0, 24);
  return `rollback:${run.jiraKey}:${run.run}:${digest}`;
}

export function buildRollbackProposal(input: {
  run: RunKey;
  target: string;
  failedRevision: string;
  rollbackToRevision: string | null;
  reason: string;
  proposedAt: string;
  evidenceUrl: string;
}): RollbackProposal {
  const shortSha = input.failedRevision.trim().toLowerCase().slice(0, 12);
  return {
    revision: `rollback-${shortSha}`,
    target: input.target.trim(),
    failedRevision: input.failedRevision.trim(),
    rollbackToRevision: input.rollbackToRevision ? input.rollbackToRevision.trim() : null,
    reason: input.reason.trim().slice(0, 1_000),
    evidenceUrl: input.evidenceUrl.trim(),
    proposedAt: input.proposedAt,
  };
}

export function toPostMergeDeployment(record: DeploymentRunRecord): PostMergeDeployment {
  if (record.status === 'skipped' || !record.deployRequired) {
    return {
      required: false,
      status: 'skipped',
      detail: record.detail.slice(0, 1_000),
      url: null,
    };
  }
  const evidence = {
    target: record.target,
    smokeCheck: record.smokeCheck
      ? { status: record.smokeCheck.status, detail: record.smokeCheck.detail.slice(0, 1_000), url: record.smokeCheck.url }
      : null,
  };
  if (record.status === 'succeeded') {
    return {
      required: true,
      status: 'succeeded',
      detail: record.detail.slice(0, 1_000),
      url: record.deployment?.url ?? record.smokeCheck?.url ?? null,
      ...evidence,
    };
  }
  if (record.status === 'deploying' || record.status === 'deployed' || record.status === 'rolling-back') {
    return {
      required: true,
      status: 'pending',
      detail: record.detail.slice(0, 1_000),
      url: record.deployment?.url ?? null,
      ...evidence,
    };
  }
  return {
    required: true,
    status: 'failed',
    detail: (record.interventionDetail ?? record.detail).slice(0, 1_000),
    url: record.rollbackExecution?.url ?? record.deployment?.url ?? record.smokeCheck?.url ?? null,
    ...evidence,
    resolution: record.status === 'rollback-proposed' ? 'rollback-pending'
      : record.status === 'rolled-back' ? 'rolled-back' : 'intervention-required',
  };
}

export function validDeploymentUrl(value: string, name: string): string {
  const url = URL.parse(value);
  const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(url?.hostname ?? '');
  if (!url || url.username || url.password || url.hash
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) {
    throw new Error(`${name} must use HTTPS, or loopback HTTP for local fixtures, without credentials or fragment.`);
  }
  return url.href;
}

export function httpDeploymentProvider(
  config: HttpDeploymentProviderConfig,
  fetchFn: DeploymentFetchLike = fetch,
  now: () => Date = () => new Date(),
): DeploymentProvider {
  const deployUrl = validDeploymentUrl(config.deployUrl, 'DEPLOY_PROVIDER_URL');
  const smokeUrl = validDeploymentUrl(config.smokeUrl, 'DEPLOY_SMOKE_URL');
  const rollbackUrl = validDeploymentUrl(config.rollbackUrl, 'DEPLOY_ROLLBACK_URL');
  const authHeaders: Record<string, string> = config.token
    ? { Authorization: `Bearer ${config.token}` }
    : {};

  return {
    async deploy(input) {
      const response = await fetchFn(deployUrl, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
        headers: {
          'content-type': 'application/json',
          'idempotency-key': input.idempotencyKey,
          ...authHeaders,
        },
        body: JSON.stringify({
          jiraKey: input.run.jiraKey,
          run: input.run.run,
          target: input.target,
          revision: input.revision,
        }),
      });
      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      const data = isObject(body) ? body : {};
      const statusText = typeof data.status === 'string' ? data.status.trim().toLowerCase() : null;
      if (response.status === 202 || (statusText && ['queued', 'pending', 'in_progress', 'running', 'accepted'].includes(statusText))) {
        throw new Error(`Deployment to ${input.target} is still in progress (HTTP ${response.status}${statusText ? `, status=${statusText}` : ''})`);
      }
      const succeeded = response.ok && statusText !== 'failed';
      return {
        deploymentId: text(data.deploymentId) ?? `deploy-${input.idempotencyKey}`,
        status: succeeded ? 'succeeded' : 'failed',
        target: input.target,
        revision: input.revision,
        previousRevision: text(data.previousRevision),
        url: text(data.url),
        detail: (text(data.detail) ?? (succeeded
          ? `Deployment to ${input.target} succeeded (HTTP ${response.status})`
          : `Deployment to ${input.target} failed (HTTP ${response.status})`)).slice(0, 1_000),
        deployedAt: now().toISOString(),
      };
    },

    async runSmokeCheck(input) {
      const targetUrl = new URL(smokeUrl);
      targetUrl.searchParams.set('target', input.target);
      targetUrl.searchParams.set('phase', input.phase);
      if (input.revision) targetUrl.searchParams.set('revision', input.revision);
      let response: Response;
      try {
        response = await fetchFn(targetUrl, {
          method: 'GET',
          redirect: 'error',
          signal: AbortSignal.timeout(10_000),
          headers: authHeaders,
        });
      } catch (error) {
        return {
          status: 'failed',
          phase: input.phase,
          target: input.target,
          revision: input.revision,
          url: targetUrl.href,
          httpStatus: null,
          detail: `Smoke check request failed: ${error instanceof Error ? error.message : String(error)}`.slice(0, 1_000),
          checkedAt: now().toISOString(),
        };
      }
      let rawText: string;
      try {
        rawText = await response.text();
      } catch (error) {
        return {
          status: 'failed',
          phase: input.phase,
          target: input.target,
          revision: input.revision,
          url: targetUrl.href,
          httpStatus: response.status,
          detail: `Smoke check response body incomplete: ${error instanceof Error ? error.message : String(error)}`.slice(0, 1_000),
          checkedAt: now().toISOString(),
        };
      }
      let body: unknown = null;
      const trimmed = rawText.trim();
      const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
      if (trimmed && contentType.includes('json')) {
        try {
          body = JSON.parse(trimmed);
        } catch {
          return {
            status: 'failed',
            phase: input.phase,
            target: input.target,
            revision: input.revision,
            url: targetUrl.href,
            httpStatus: response.status,
            detail: `Smoke check returned malformed JSON body (HTTP ${response.status})`.slice(0, 1_000),
            checkedAt: now().toISOString(),
          };
        }
      } else if (trimmed && !contentType && trimmed.startsWith('{')) {
        try {
          body = JSON.parse(trimmed);
        } catch {
          body = null;
        }
      }
      const data = isObject(body) ? body : {};
      const healthy = response.ok && data.status !== 'failed' && data.status !== 'unhealthy' && data.status !== 'degraded';
      return {
        status: healthy ? 'passed' : 'failed',
        phase: input.phase,
        target: input.target,
        revision: input.revision,
        url: targetUrl.href,
        httpStatus: response.status,
        detail: (text(data.detail) ?? (healthy
          ? `Service health smoke check passed for ${input.target} (HTTP ${response.status})`
          : `Service health smoke check failed for ${input.target} (HTTP ${response.status})`)).slice(0, 1_000),
        checkedAt: now().toISOString(),
      };
    },

    async rollback(input) {
      const response = await fetchFn(rollbackUrl, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
        headers: {
          'content-type': 'application/json',
          'idempotency-key': input.idempotencyKey,
          ...authHeaders,
        },
        body: JSON.stringify({
          jiraKey: input.run.jiraKey,
          run: input.run.run,
          target: input.target,
          failedRevision: input.failedRevision,
          rollbackToRevision: input.rollbackToRevision,
          approvedBy: input.approvedBy,
        }),
      });
      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      const data = isObject(body) ? body : {};
      const statusText = typeof data.status === 'string' ? data.status.trim().toLowerCase() : null;
      if (response.status === 202 || (statusText && ['queued', 'pending', 'in_progress', 'running', 'accepted'].includes(statusText))) {
        throw new Error(`Rollback on ${input.target} is still in progress (HTTP ${response.status}${statusText ? `, status=${statusText}` : ''})`);
      }
      const succeeded = response.ok && statusText !== 'failed';
      return {
        rollbackId: text(data.rollbackId) ?? `rollback-${input.idempotencyKey}`,
        idempotencyKey: input.idempotencyKey,
        status: succeeded ? 'succeeded' : 'failed',
        target: input.target,
        restoredRevision: text(data.restoredRevision) ?? input.rollbackToRevision,
        url: text(data.url),
        detail: (text(data.detail) ?? (succeeded
          ? `Rollback on ${input.target} succeeded (HTTP ${response.status})`
          : `Rollback on ${input.target} failed (HTTP ${response.status})`)).slice(0, 1_000),
        executedAt: now().toISOString(),
      };
    },
  };
}
