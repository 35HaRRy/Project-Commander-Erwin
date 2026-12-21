import type { FastifyPluginAsync } from 'fastify';
import type { DeploymentStore } from './deployment-store';

export interface DeploymentApiOptions {
  store: DeploymentStore;
}

const jiraKey = { type: 'string', pattern: '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$' };
const runNumber = { type: 'string', pattern: '^[1-9][0-9]{0,9}$' };

export const registerDeploymentApi: FastifyPluginAsync<DeploymentApiOptions> = async (app, options) => {
  app.get<{ Params: { jiraKey: string; run: string } }>('/runs/:jiraKey/:run/deployment', {
    schema: { params: { type: 'object', properties: { jiraKey, run: runNumber } } },
  }, async (request, reply) => {
    const run = Number(request.params.run);
    if (run > 2_147_483_647) return reply.code(400).send({ message: 'Run number is out of range' });
    const record = await options.store.read({ jiraKey: request.params.jiraKey, run });
    if (!record) return reply.code(404).send({ message: 'No deployment record found for this Run' });
    return record;
  });

  app.get<{ Querystring: { limit?: string } }>('/deployments/interventions', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          limit: { type: 'string', pattern: '^[1-9][0-9]{0,2}$' },
        },
      },
    },
  }, async (request) => {
    const limit = request.query.limit ? Number(request.query.limit) : 50;
    const interventions = await options.store.listInterventions(limit);
    return { interventions };
  });
};
