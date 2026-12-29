import type { FastifyInstance } from 'fastify';
import type { Client } from '@temporalio/client';
import type { Pool } from 'pg';
import { pgAgentAssignmentStore } from './agent-assignment-store.js';
import { verifiedActor } from './auth-middleware.js';
import type { DashboardReviewConsentState } from './dashboard-agents-contract.js';
import { resolveProjectPolicy } from './project-policy-store.js';
import { reviewPolicyChangedSignalName } from './review-consent.js';
import {
  grantReviewConsent,
  listReviewConsents,
  listReviewHolds,
  previewReviewer,
  revokeReviewConsent,
} from './review-consent-store.js';

const path = '/agent-assignments/review-consent/:projectKey';
const params = {
  type: 'object',
  required: ['projectKey'],
  properties: { projectKey: { type: 'string', pattern: '^[A-Z][A-Z0-9_]{1,19}$' } },
};

export async function registerReviewConsentApi(app: FastifyInstance, { pool, temporal }: { pool: Pool; temporal: Client }) {
  const assignments = pgAgentAssignmentStore(pool);

  async function projectInput(projectKey: string) {
    const { effective } = await assignments.resolveExecutableEffective(projectKey);
    return {
      implementer: effective.implementer,
      preferred: effective.reviewer,
      policy: await resolveProjectPolicy(pool, projectKey),
      minimumTier: 'mid' as const,
    };
  }

  async function readState(projectKey: string): Promise<DashboardReviewConsentState> {
    const input = await projectInput(projectKey);
    const [selection, consents, holds] = await Promise.all([
      previewReviewer(pool, projectKey, input),
      listReviewConsents(pool, projectKey),
      listReviewHolds(pool, projectKey),
    ]);
    return {
      projectKey,
      policyMissing: input.policy.missing,
      reviewer: selection.status === 'held'
        ? { status: 'held', reason: selection.reason, continueAvailable: selection.continueAvailable }
        : {
          status: 'selected',
          agent: selection.candidate.agent,
          model: selection.candidate.model,
          separation: selection.authorization.separation,
        },
      activeConsent: consents.find((consent) => consent.status === 'active') ?? null,
      history: consents,
      holds,
    };
  }

  // A missed signal is harmless: held Runs also re-evaluate on a timer.
  async function wakeHeldRuns(projectKey: string): Promise<void> {
    await Promise.all((await listReviewHolds(pool, projectKey)).map((hold) =>
      temporal.workflow.getHandle(hold.workflowId).signal(reviewPolicyChangedSignalName)
        .catch((error) => app.log.warn({ err: error, workflowId: hold.workflowId }, 'Held Run could not be signalled'))));
  }

  app.get<{ Params: { projectKey: string } }>(path, { schema: { params } }, async (request) =>
    readState(request.params.projectKey));

  app.post<{ Params: { projectKey: string } }>(path, { schema: { params } }, async (request, reply) => {
    const { projectKey } = request.params;
    const result = await grantReviewConsent(pool, projectKey, verifiedActor(request), await projectInput(projectKey));
    if (result.status === 'not-needed') {
      await wakeHeldRuns(projectKey);
      return reply.code(409).send({ code: 'consent-not-needed', message: 'A separate review provider is available; consent is not needed.' });
    }
    if (result.status === 'not-eligible') {
      return reply.code(409).send({
        code: 'consent-not-eligible',
        message: 'No connected reviewer meets the Project privacy, billing and tier rules. Connect or restore a permitted provider.',
      });
    }
    await wakeHeldRuns(projectKey);
    return reply.code(result.status === 'granted' ? 201 : 200).send(await readState(projectKey));
  });

  app.delete<{ Params: { projectKey: string } }>(path, { schema: { params } }, async (request, reply) => {
    const { projectKey } = request.params;
    if (!await revokeReviewConsent(pool, projectKey, verifiedActor(request))) {
      return reply.code(404).send({ code: 'consent-not-active', message: 'This Project has no active review consent.' });
    }
    return readState(projectKey);
  });
}
