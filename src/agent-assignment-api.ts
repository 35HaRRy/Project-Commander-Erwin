import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { allowedProjectsForRequest } from './auth-middleware';
import { agentProviders, type AgentProvider } from './acp-validation.js';
import {
  assignmentRoles,
  defaultRoleAssignments,
  modelCatalog,
  resolveEffectiveAssignments,
  type EffectiveAssignmentMap,
  type ProjectPolicy,
  type RoleAssignment,
  type RoleAssignmentOverrides,
} from './agent-assignments.js';
import {
  AgentAssignmentStoreError,
  applyExecutableDefaultAccounts,
  pgAgentAssignmentStore,
  validateAssignmentCandidate,
  validateExecutableAssignments,
  type AssignmentChangeStatus,
  type AssignmentScopeType,
  type PullRequestEvidence,
} from './agent-assignment-store.js';
import { assignmentChangeApprovalArtifact } from './agent-assignment-approval.js';
import {
  githubApprovalVerifierFromEnv,
  type PullRequestApprovalVerifier,
} from './github-approval.js';

const projectKeyPattern = '^[A-Z][A-Z0-9_]{1,19}$';
const projectKeySchema = { type: 'string', pattern: projectKeyPattern };
const jiraKeySchema = { type: 'string', pattern: '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$' };
const runSchema = { type: 'string', pattern: '^[1-9][0-9]{0,9}$' };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function inputError(message: string): Error & { statusCode: number } {
  const error = new Error(message) as Error & { statusCode: number };
  error.statusCode = 400;
  return error;
}

function requiredString(value: unknown, name: string, maximum = 500): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || value.includes('\0')) {
    throw inputError(`${name} must be a nonempty string of at most ${maximum} characters.`);
  }
  return value.trim();
}

function optionalString(value: unknown, name: string, maximum = 500): string | undefined {
  if (value === undefined) return undefined;
  return requiredString(value, name, maximum);
}

function parseProjectKey(value: unknown, name = 'projectKey'): string {
  const key = requiredString(value, name, 20);
  if (!new RegExp(projectKeyPattern).test(key)) throw inputError(`${name} must be an uppercase Jira project key.`);
  return key;
}

function parseAgent(value: unknown): AgentProvider {
  const agent = requiredString(value, 'agent', 100);
  if (!(agentProviders as readonly string[]).includes(agent)) {
    throw inputError(`agent must be one of ${agentProviders.join(', ')}.`);
  }
  return agent as AgentProvider;
}

function parseRoleAssignment(value: unknown, role: string): RoleAssignment & { accountAlias: string } {
  if (!isObject(value)) throw inputError(`assignments.${role} must be an object.`);
  const allowed = new Set(['agent', 'model', 'accountAlias']);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw inputError(`assignments.${role} contains unsupported field ${key}.`);
  }
  return {
    agent: parseAgent(value.agent),
    model: requiredString(value.model, `assignments.${role}.model`, 200),
    accountAlias: requiredString(value.accountAlias, `assignments.${role}.accountAlias`, 200),
  };
}

function parseAssignments(value: unknown, scopeType: AssignmentScopeType): RoleAssignmentOverrides {
  if (!isObject(value)) throw inputError('assignments must be an object keyed by role.');
  const parsed: RoleAssignmentOverrides = {};
  for (const key of Object.keys(value)) {
    if (!(assignmentRoles as readonly string[]).includes(key)) {
      throw inputError(`assignments contains unsupported role ${key}.`);
    }
    if (value[key] === null) continue;
    parsed[key as keyof RoleAssignmentOverrides] = parseRoleAssignment(value[key], key);
  }
  if (scopeType === 'global') {
    for (const role of assignmentRoles) {
      if (!parsed[role]) throw inputError(`A global assignment version requires assignments.${role}.`);
    }
  }
  return parsed;
}

export function parsePullRequest(value: unknown): PullRequestEvidence {
  if (!isObject(value)) throw inputError('pullRequest must be an object.');
  const allowed = new Set(['url', 'number', 'title']);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw inputError(`pullRequest contains unsupported field ${key}.`);
  }
  const urlText = requiredString(value.url, 'pullRequest.url', 2000);
  let url: URL;
  try {
    url = new URL(urlText);
  } catch {
    throw inputError('pullRequest.url must be a valid URL.');
  }
  const number = value.number;
  if (typeof number !== 'number' || !Number.isInteger(number) || number < 1 || number > 999_999_999) {
    throw inputError('pullRequest.number must be a positive integer.');
  }
  const pullPath = /^\/[^/]+\/[^/]+\/pull\/(\d+)$/.exec(url.pathname);
  if (url.protocol !== 'https:' || url.username || url.password || url.hostname !== 'github.com' || !pullPath || Number(pullPath[1]) !== number) {
    throw inputError('pullRequest must identify the approving GitHub pull request as https://github.com/<owner>/<repo>/pull/<number>.');
  }
  const title = optionalString(value.title, 'pullRequest.title', 500);
  return {
    url: url.href,
    number,
    ...(title ? { title } : {}),
  };
}

function parseProjectPolicy(value: unknown): ProjectPolicy | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw inputError('project must be an object.');
  const allowed = new Set(['confidential', 'permittedProviders']);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw inputError(`project contains unsupported field ${key}.`);
  }
  if (value.confidential !== undefined && typeof value.confidential !== 'boolean') {
    throw inputError('project.confidential must be a boolean.');
  }
  if (value.permittedProviders !== undefined) {
    if (!Array.isArray(value.permittedProviders) || value.permittedProviders.some((provider) => typeof provider !== 'string' || !provider.trim())) {
      throw inputError('project.permittedProviders must be an array of nonempty strings.');
    }
  }
  return {
    ...(typeof value.confidential === 'boolean' ? { confidential: value.confidential } : {}),
    ...(Array.isArray(value.permittedProviders)
      ? { permittedProviders: value.permittedProviders.map((provider) => (provider as string).trim().toLowerCase()) }
      : {}),
  };
}

function parseIsoDate(value: unknown, name: string): string {
  const text = requiredString(value, name, 100);
  if (!Number.isFinite(Date.parse(text))) throw inputError(`${name} must be an ISO date/time.`);
  return new Date(text).toISOString();
}

function publicAssignments(assignments: EffectiveAssignmentMap) {
  return Object.fromEntries(Object.entries(assignments).map(([role, assignment]) => [role, {
    role: assignment.role,
    agent: assignment.agent,
    model: assignment.model,
    accountAlias: assignment.accountAlias,
    modelProvider: assignment.modelProvider,
    source: assignment.source,
    sourceVersionId: assignment.sourceVersionId,
  }]));
}

function errorReply(error: unknown, reply: FastifyReply) {
  if (error instanceof AgentAssignmentStoreError) {
    return reply.code(error.statusCode).send({ message: error.message, code: error.code });
  }
  if (typeof error === 'object' && error !== null && 'statusCode' in error && typeof error.statusCode === 'number') {
    return reply.code(error.statusCode).send({ message: error instanceof Error ? error.message : String(error) });
  }
  throw error;
}

export async function registerAgentAssignments(
  app: FastifyInstance,
  options: { pool: Pool; approvalVerifier?: PullRequestApprovalVerifier },
): Promise<void> {
  const store = pgAgentAssignmentStore(options.pool);
  const approvalVerifier = options.approvalVerifier ?? githubApprovalVerifierFromEnv();

  async function resolveStored(projectKey?: string, overrides?: RoleAssignmentOverrides, client?: PoolClient) {
    const versions = await store.activeVersionSnapshots(projectKey, client);
    const projectVersion = overrides === undefined
      ? versions.project
      : { versionId: 'preview', assignments: overrides };
    const effective = resolveEffectiveAssignments(versions.global, projectVersion);
    return applyExecutableDefaultAccounts(effective, await store.executableDecisionAssignments(client,projectKey));
  }

  app.get<{Querystring:{projectKey?:string}}>('/agent-assignment-decision-table',{schema:{querystring:{type:'object',additionalProperties:false,properties:{projectKey:projectKeySchema}}}}, async (request) => {
    const projectKey=request.query.projectKey;
    const [catalog, assignments] = await Promise.all([
      store.decisionCatalog(),
      store.executableDecisionAssignments(undefined,projectKey),
    ]);
    const missingDefaults = assignmentRoles.flatMap((role) => {
      const fallback = defaultRoleAssignments[role];
      return assignments.some((assignment) => assignment.role === role
        && assignment.agent === fallback.agent
        && assignment.model === fallback.model)
        ? []
        : [{ role, agent: fallback.agent, model: fallback.model }];
    });
    return {
      setupRequired: missingDefaults.length > 0,
      setup: {
        action: missingDefaults.length ? 'connect-subscription-accounts' : 'none',
        missingDefaults,
      },
      catalog: catalog.map((option) => ({
        decisionKey: option.decisionKey,
        role: option.role,
        agent: option.agent,
        model: option.model,
        modelProvider: option.modelProvider,
        tier: option.tier,
        defaultRank: option.defaultRank,
        execution: option.execution,
      })),
      assignments: assignments.map((assignment) => ({
        decisionKey: assignment.decisionKey,
        role: assignment.role,
        agent: assignment.agent,
        model: assignment.model,
        accountAlias: assignment.accountAlias,
        modelProvider: assignment.modelProvider,
        tier: assignment.tier,
        defaultRank: assignment.defaultRank,
        execution: assignment.execution,
      })),
    };
  });

  app.get('/agent-assignment-models', async () => ({
    models: modelCatalog.map((entry) => ({
      model: entry.model,
      provider: entry.provider,
      tier: entry.tier,
      free: entry.free,
      agents: entry.agents,
      evaluated: entry.evaluated,
      evaluationReference: entry.evaluationReference,
    })),
  }));

  app.get<{ Querystring: { projectKey?: string } }>('/agent-assignments/effective', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: { projectKey: projectKeySchema },
      },
    },
  }, async (request, reply) => {
    try {
      const projectKey = request.query.projectKey ? parseProjectKey(request.query.projectKey) : undefined;
      const effective = await resolveStored(projectKey);
      const validation = await validateExecutableAssignments(store, effective,{projectKey});
      return {
        projectKey: projectKey ?? null,
        assignments: publicAssignments(effective),
        validation,
      };
    } catch (error) {
      return errorReply(error, reply);
    }
  });

  app.post<{ Body: unknown }>('/agent-assignments/preview', {
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          scopeType: { type: 'string', enum: ['global', 'project'] },
          projectKey: projectKeySchema,
          project: { type: 'object' },
          overrides: { type: 'object' },
          implementerActualProvider: { type: 'string', minLength: 1, maxLength: 100 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      if (!isObject(request.body)) throw inputError('Preview body must be an object.');
      const scopeType = request.body.scopeType === 'global' ? 'global' : 'project';
      const projectKey = scopeType === 'global' || request.body.projectKey === undefined
        ? undefined
        : parseProjectKey(request.body.projectKey);
      const overrides = request.body.overrides === undefined
        ? undefined
        : parseAssignments(request.body.overrides, scopeType);
      const project = parseProjectPolicy(request.body.project);
      const implementerActualProvider = request.body.implementerActualProvider === undefined
        ? undefined
        : requiredString(request.body.implementerActualProvider, 'implementerActualProvider', 100).toLowerCase();
      if (scopeType === 'global') {
        const candidateGlobal = overrides ? { versionId: 'preview', assignments: overrides } : (await store.activeVersionSnapshots()).global;
        const effective = resolveEffectiveAssignments(candidateGlobal, null);
        const baseValidation = await validateExecutableAssignments(store, effective, { implementerActualProvider });
        const issues = [...baseValidation.issues];
        for (const projectVersion of await store.activeProjectVersionSnapshots()) {
          const projectEffective = resolveEffectiveAssignments(candidateGlobal, {
            versionId: projectVersion.versionId,
            assignments: projectVersion.assignments,
          });
          const projectValidation = await validateExecutableAssignments(store, projectEffective, {
            project: projectVersion.projectPolicy ?? undefined,projectKey:projectVersion.projectKey??undefined,
          });
          issues.push(...projectValidation.issues.map((issue) => ({
            ...issue,
            detail: `[${projectVersion.projectKey}] ${issue.detail}`,
          })));
        }
        return {
          projectKey: null,
          assignments: publicAssignments(effective),
          validation: { status: issues.length ? 'invalid' : 'valid', issues },
        };
      }
      const effective = await resolveStored(projectKey, overrides);
      const validation = await validateExecutableAssignments(store, effective, { project, implementerActualProvider,projectKey });
      return {
        projectKey: projectKey ?? null,
        assignments: publicAssignments(effective),
        validation,
      };
    } catch (error) {
      return errorReply(error, reply);
    }
  });

  app.post<{ Body: unknown }>('/agent-assignment-changes', {
    schema: {
      body: {
        type: 'object',
        required: ['actor', 'scopeType', 'assignments', 'pullRequest'],
        additionalProperties: false,
        properties: {
          actor: { type: 'string', minLength: 1, maxLength: 200 },
          scopeType: { type: 'string', enum: ['global', 'project'] },
          projectKey: projectKeySchema,
          project: { type: 'object' },
          assignments: { type: 'object' },
          pullRequest: { type: 'object' },
          summary: { type: 'string', maxLength: 1000 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      if (!isObject(request.body)) throw inputError('Change body must be an object.');
      const actor = requiredString(request.body.actor, 'actor', 200);
      const scopeType = requiredString(request.body.scopeType, 'scopeType', 20) as AssignmentScopeType;
      if (!['global', 'project'].includes(scopeType)) throw inputError('scopeType must be global or project.');
      const projectKey = scopeType === 'project' ? parseProjectKey(request.body.projectKey) : undefined;
      if (scopeType === 'global' && request.body.projectKey !== undefined) {
        throw inputError('projectKey is only valid for a project assignment change.');
      }
      const assignments = parseAssignments(request.body.assignments, scopeType);
      const projectPolicy = parseProjectPolicy(request.body.project);
      if (scopeType === 'project' && !projectPolicy) {
        throw inputError('project assignment changes require project confidentiality and provider policy in project.');
      }
      if (scopeType === 'global' && request.body.project !== undefined) {
        throw inputError('project policy is only valid for a project assignment change.');
      }
      const pullRequest = parsePullRequest(request.body.pullRequest);
      const summary = optionalString(request.body.summary, 'summary', 1000) ?? '';
      const candidate = { scopeType, projectKey: projectKey ?? null, projectPolicy, assignments };
      const validation = await validateAssignmentCandidate(store, candidate);
      if (validation.status === 'invalid') {
        return reply.code(422).send({
          message: 'Agent assignment change is not executable from the assignment decision table',
          validation,
        });
      }
      const change = await store.createChange({ scopeType, projectKey, projectPolicy, assignments, pullRequest, summary, actor });
      const approvalArtifact = assignmentChangeApprovalArtifact(change);
      return reply.code(201).send({
        ...change,
        approvalMarker: approvalArtifact.approvalMarker,
        approvalArtifact,
        validation,
      });
    } catch (error) {
      return errorReply(error, reply);
    }
  });

  app.get<{ Querystring: { scopeType?: string; projectKey?: string; status?: string } }>('/agent-assignment-changes', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          scopeType: { type: 'string', enum: ['global', 'project'] },
          projectKey: projectKeySchema,
          status: { type: 'string', enum: ['pending-approval', 'active', 'superseded', 'rejected'] },
        },
      },
    },
  }, async (request) => {
    const changes = await store.listChanges({
      scopeType: request.query.scopeType as AssignmentScopeType | undefined,
      projectKey: request.query.projectKey,
      status: request.query.status as AssignmentChangeStatus | undefined,
    });
    const allowed = allowedProjectsForRequest(request);
    return { changes: allowed && allowed !== 'all'
      ? changes.filter(change => change.projectKey !== null && allowed.has(change.projectKey))
      : changes };
  });

  app.post<{ Params: { versionId: string }; Body: unknown }>('/agent-assignment-changes/:versionId/activate', {
    schema: {
      params: {
        type: 'object',
        required: ['versionId'],
        properties: { versionId: { type: 'string', format: 'uuid' } },
      },
      body: {
        type: 'object',
        required: ['actor', 'approvedBy', 'approvedAt', 'pullRequest'],
        additionalProperties: false,
        properties: {
          actor: { type: 'string', minLength: 1, maxLength: 200 },
          approvedBy: { type: 'string', minLength: 1, maxLength: 200 },
          approvedAt: { type: 'string', minLength: 1, maxLength: 100 },
          pullRequest: { type: 'object' },
        },
      },
    },
  }, async (request, reply) => {
    try {
      if (!isObject(request.body)) throw inputError('Activation body must be an object.');
      const actor = requiredString(request.body.actor, 'actor', 200);
      const approvedBy = requiredString(request.body.approvedBy, 'approvedBy', 200);
      const approvedAt = parseIsoDate(request.body.approvedAt, 'approvedAt');
      const pullRequest = parsePullRequest(request.body.pullRequest);
      const change = await store.readChange(request.params.versionId);
      if (!change) return reply.code(404).send({ message: 'Agent assignment change not found' });
      if (change.pullRequest.url !== pullRequest.url || change.pullRequest.number !== pullRequest.number) {
        return reply.code(409).send({
          message: 'Activation pull request evidence must match the pull request submitted for approval',
          code: 'pull-request-mismatch',
        });
      }
      const approvalArtifact = assignmentChangeApprovalArtifact(change);
      const approvalVerification = await approvalVerifier.verify({
        pullRequest,
        approvedBy,
        approvedAt,
        requiredApprovalArtifact: {
          path: approvalArtifact.path,
          content: approvalArtifact.content,
          approvalMarker: approvalArtifact.approvalMarker,
        },
      });
      if (approvalVerification.status !== 'verified') {
        return reply.code(422).send({
          message: 'GitHub pull request approval could not be verified',
          code: approvalVerification.code,
          detail: approvalVerification.detail,
        });
      }
      const verifiedPullRequest = {
        ...pullRequest,
        verification: approvalVerification.evidence,
      };
      const activation = await store.activateChange(request.params.versionId, {
        actor,
        approvedBy,
        approvedAt,
        pullRequest: verifiedPullRequest,
      }, (client) => validateAssignmentCandidate(store, change, client));
      if (!activation.change) {
        return reply.code(422).send({
          message: 'Agent assignment change failed validation and cannot be activated',
          validation: activation.validation,
        });
      }
      return { ...activation.change, validation: activation.validation };
    } catch (error) {
      return errorReply(error, reply);
    }
  });

  app.get<{ Params: { jiraKey: string; run: string } }>('/runs/:jiraKey/:run/agent-assignments', {
    schema: {
      params: {
        type: 'object',
        properties: { jiraKey: jiraKeySchema, run: runSchema },
      },
    },
  }, async (request, reply) => {
    const pins = await store.readRunPins({ jiraKey: request.params.jiraKey, run: Number(request.params.run) });
    if (!pins.length) return reply.code(404).send({ message: 'No agent assignment pins found for this Run' });
    return {
      jiraKey: request.params.jiraKey,
      run: Number(request.params.run),
      assignments: Object.fromEntries(pins.map((pin) => [pin.role, pin])),
    };
  });
}
