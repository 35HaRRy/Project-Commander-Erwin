import type { FastifyPluginAsync } from 'fastify';
import type { Pool } from 'pg';
import { parsePullRequest } from './agent-assignment-api';
import { assignmentChangeApprovalArtifact } from './agent-assignment-approval';
import {
  pgAgentAssignmentStore,
  validateAssignmentCandidate,
  type AgentAssignmentChange,
} from './agent-assignment-store';
import { monthPattern, normalizeDecisionOutcome, stage1DecisionPoints, type Stage1DecisionPoint } from './role-scorecard';
import { createRoleScorecardActivities } from './role-scorecard-activities';
import { pgRoleScorecardStore, type RoutingProposal, type StoredRoleScorecard } from './role-scorecard-store';

const actorSchema = { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' };
const monthSchema = { type: 'string', pattern: monthPattern };

function proposalArtifact(proposal: RoutingProposal) {
  return assignmentChangeApprovalArtifact({
    versionId: proposal.proposalId, scopeType: 'global', projectKey: null, projectPolicy: null, assignments: proposal.assignments,
  });
}

function publicScorecard(stored: StoredRoleScorecard) {
  return {
    ...stored,
    proposal: stored.proposal && { ...stored.proposal, approvalArtifact: proposalArtifact(stored.proposal) },
  };
}

export const registerRoleScorecardApi: FastifyPluginAsync<{ pool: Pool; evidencePool?: Pool }> = async (
  app,
  { pool, evidencePool },
) => {
  const store = pgRoleScorecardStore(pool);
  const assignmentStore = pgAgentAssignmentStore(pool);
  const { generateRoleScorecard } = createRoleScorecardActivities({ evidencePool: evidencePool ?? pool, writerPool: pool });

  app.get('/role-scorecards', async () => ({ scorecards: await store.listMonths() }));

  app.get<{ Params: { month: string } }>('/role-scorecards/:month', {
    schema: { params: { type: 'object', required: ['month'], properties: { month: monthSchema } } },
  }, async (request, reply) => {
    const stored = await store.readMonth(request.params.month);
    return stored ? publicScorecard(stored) : reply.code(404).send({ message: 'No role scorecard found for this month' });
  });

  app.post<{ Body: { actor: string; month?: string } }>('/role-scorecards', {
    schema: {
      body: {
        type: 'object', required: ['actor'], additionalProperties: false,
        properties: { actor: actorSchema, month: monthSchema },
      },
    },
  }, async (request, reply) => {
    try {
      const { created, ...stored } = await generateRoleScorecard({ month: request.body.month, actor: request.body.actor.trim() });
      return reply.code(created ? 201 : 200).send(publicScorecard(stored));
    } catch (error) {
      if (error instanceof RangeError) return reply.code(409).send({ message: error.message, code: 'month-not-ended' });
      throw error;
    }
  });

  app.post<{ Params: { proposalId: string }; Body: { actor: string; pullRequest: unknown } }>('/routing-proposals/:proposalId/submit', {
    schema: {
      params: { type: 'object', required: ['proposalId'], properties: { proposalId: { type: 'string', format: 'uuid' } } },
      body: {
        type: 'object', required: ['actor', 'pullRequest'], additionalProperties: false,
        properties: { actor: actorSchema, pullRequest: { type: 'object' } },
      },
    },
  }, async (request, reply) => {
    const proposal = await store.readProposal(request.params.proposalId);
    if (!proposal) return reply.code(404).send({ message: 'Routing proposal not found' });
    const pullRequest = parsePullRequest(request.body.pullRequest);
    const replay = (change: AgentAssignmentChange) => (change.pullRequest.url === pullRequest.url
      ? reply.code(200).send({ ...change, approvalArtifact: proposalArtifact(proposal) })
      : reply.code(409).send({ message: 'Routing proposal was submitted with another pull request', code: 'pull-request-mismatch' }));

    const submitted = await assignmentStore.readChange(proposal.proposalId);
    if (submitted) return replay(submitted);

    const { global } = await assignmentStore.activeVersionSnapshots();
    if ((global?.versionId ?? null) !== proposal.baselineVersionId) {
      return reply.code(409).send({
        message: 'Global routing changed after this proposal was generated',
        code: 'routing-baseline-changed',
      });
    }
    const candidate = { scopeType: 'global' as const, projectKey: null, assignments: proposal.assignments };
    const validation = await validateAssignmentCandidate(assignmentStore, candidate);
    if (validation.status === 'invalid') {
      return reply.code(422).send({ message: 'Routing proposal is no longer executable', validation });
    }
    try {
      const change = await assignmentStore.createChange({
        versionId: proposal.proposalId, scopeType: 'global', assignments: proposal.assignments,
        pullRequest, summary: proposal.summary, actor: request.body.actor.trim(),
      });
      return reply.code(201).send({ ...change, approvalArtifact: proposalArtifact(proposal), validation });
    } catch (error) {
      const concurrent = await assignmentStore.readChange(proposal.proposalId);
      if (concurrent) return replay(concurrent);
      throw error;
    }
  });

  app.post<{
    Params: { jiraKey: string; run: string };
    Body: { decisionPoint: Stage1DecisionPoint; evaluator: string; evaluatorVersion: string; outcome: unknown; actor: string };
  }>('/runs/:jiraKey/:run/decision-comparisons', {
    schema: {
      params: {
        type: 'object', required: ['jiraKey', 'run'],
        properties: {
          jiraKey: { type: 'string', pattern: '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$' },
          run: { type: 'string', pattern: '^[1-9][0-9]{0,8}$' },
        },
      },
      body: {
        type: 'object', required: ['decisionPoint', 'evaluator', 'evaluatorVersion', 'outcome', 'actor'], additionalProperties: false,
        properties: {
          decisionPoint: { type: 'string', enum: [...stage1DecisionPoints] },
          evaluator: actorSchema, evaluatorVersion: actorSchema, outcome: { type: 'object' }, actor: actorSchema,
        },
      },
    },
  }, async (request, reply) => {
    const { decisionPoint, evaluator, evaluatorVersion, actor } = request.body;
    const outcome = normalizeDecisionOutcome(decisionPoint, request.body.outcome);
    if (!outcome) return reply.code(400).send({ message: `outcome does not match the ${decisionPoint} decision shape` });
    const result = await store.recordComparison({
      jiraKey: request.params.jiraKey, run: Number(request.params.run), decisionPoint,
      evaluator: evaluator.trim(), evaluatorVersion: evaluatorVersion.trim(), outcome, actor: actor.trim(),
    });
    const codes = { recorded: 201, duplicate: 200, 'decision-not-found': 404, conflict: 409 };
    return reply.code(codes[result.status]).send(result);
  });
};
