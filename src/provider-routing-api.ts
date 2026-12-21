import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool } from 'pg';
import {
  escalationTriggers,
  providerHealthStates,
  ProviderRoutingInputError,
  routingBillingChoices,
  routingEfforts,
  routingRoles,
  routingTiers,
  validateModelEnablement,
  type EscalationTrigger,
  type ProviderHealthState,
  type RoutingBillingChoice,
  type RoutingEffort,
  type RoutingRole,
  type RoutingTier,
} from './provider-routing';
import {
  pgProviderRoutingStore,
  ProviderRoutingConflictError,
  ProviderRoutingGateError,
  ProviderRoutingNotFoundError,
} from './provider-routing-store';

export interface ProviderRoutingApiOptions {
  pool: Pool;
}

const providerPattern = '^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,99}$';
const jiraKeyPattern = '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$';
const priceMicroUsd = { type: 'integer', minimum: 0, maximum: 1_000_000_000_000 };

function parseOptionalDate(value: string | undefined, field: string): Date | undefined {
  if (value === undefined) return undefined;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new ProviderRoutingInputError(`${field} must be a valid ISO-8601 timestamp`);
  }
  return parsed;
}

function handleRoutingError(reply: FastifyReply, error: unknown) {
  if (error instanceof ProviderRoutingGateError) {
    return reply.code(422).send({
      error: 'model-enablement-blocked',
      message: error.message,
      missingRequirements: error.missingRequirements,
    });
  }
  if (error instanceof ProviderRoutingInputError) {
    return reply.code(400).send({ error: 'invalid-input', message: error.message });
  }
  if (error instanceof ProviderRoutingNotFoundError) {
    return reply.code(404).send({ error: 'not-found', message: error.message });
  }
  if (error instanceof ProviderRoutingConflictError) {
    return reply.code(409).send({ error: 'conflict', message: error.message });
  }
  throw error;
}

export async function registerProviderRoutingApi(
  app: FastifyInstance,
  options: ProviderRoutingApiOptions,
): Promise<void> {
  const store = pgProviderRoutingStore(options.pool);

  app.get('/provider-routing/models', async () => {
    const models = await store.listModels();
    return {
      models: models.map((model) => ({
        ...model,
        enablement: validateModelEnablement(model),
      })),
    };
  });

  app.post<{
    Body: {
      modelKey?: string;
      provider: string;
      model: string;
      tier: RoutingTier;
      rank?: number;
      adapter: string;
      free?: boolean;
      billingChoices?: RoutingBillingChoice[];
      optional?: boolean;
      actor?: string;
    };
  }>('/provider-routing/models', {
    schema: {
      body: {
        type: 'object',
        required: ['provider', 'model', 'tier', 'adapter'],
        additionalProperties: false,
        properties: {
          modelKey: { type: 'string', minLength: 1, maxLength: 200 },
          provider: { type: 'string', pattern: providerPattern },
          model: { type: 'string', minLength: 1, maxLength: 150 },
          tier: { type: 'string', enum: routingTiers },
          rank: { type: 'integer', minimum: 0, maximum: 10_000 },
          adapter: { type: 'string', minLength: 1, maxLength: 100 },
          free: { type: 'boolean' },
          billingChoices: {
            type: 'array',
            minItems: 1,
            maxItems: 4,
            uniqueItems: true,
            items: { type: 'string', enum: routingBillingChoices },
          },
          optional: { type: 'boolean' },
          actor: { type: 'string', minLength: 1, maxLength: 120 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const model = await store.registerModel(request.body);
      return reply.code(201).send({
        model,
        enablement: validateModelEnablement(model),
      });
    } catch (error) {
      return handleRoutingError(reply, error);
    }
  });

  app.post<{
    Params: { modelKey: string };
    Body: {
      adapterSupported: boolean;
      termsVerified: boolean;
      termsReference: string;
      pricingVerified: boolean;
      inputPriceMicroUsdPerMillion: number;
      outputPriceMicroUsdPerMillion: number;
      dataUsePolicyVerified: boolean;
      dataRetentionPolicy: string;
      trainsOnCustomerData: boolean;
      actor?: string;
      verifiedAt?: string;
    };
  }>('/provider-routing/models/:modelKey/verification', {
    schema: {
      params: {
        type: 'object',
        required: ['modelKey'],
        properties: { modelKey: { type: 'string', minLength: 1, maxLength: 200 } },
      },
      body: {
        type: 'object',
        required: [
          'adapterSupported',
          'termsVerified',
          'termsReference',
          'pricingVerified',
          'inputPriceMicroUsdPerMillion',
          'outputPriceMicroUsdPerMillion',
          'dataUsePolicyVerified',
          'dataRetentionPolicy',
          'trainsOnCustomerData',
        ],
        additionalProperties: false,
        properties: {
          adapterSupported: { type: 'boolean' },
          termsVerified: { type: 'boolean' },
          termsReference: { type: 'string', minLength: 1, maxLength: 500 },
          pricingVerified: { type: 'boolean' },
          inputPriceMicroUsdPerMillion: priceMicroUsd,
          outputPriceMicroUsdPerMillion: priceMicroUsd,
          dataUsePolicyVerified: { type: 'boolean' },
          dataRetentionPolicy: { type: 'string', minLength: 1, maxLength: 300 },
          trainsOnCustomerData: { type: 'boolean' },
          actor: { type: 'string', minLength: 1, maxLength: 120 },
          verifiedAt: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const model = await store.recordModelVerification(request.params.modelKey, {
        ...request.body,
        verifiedAt: parseOptionalDate(request.body.verifiedAt, 'verifiedAt'),
      });
      return { model, enablement: validateModelEnablement(model) };
    } catch (error) {
      return handleRoutingError(reply, error);
    }
  });

  app.post<{
    Params: { modelKey: string };
    Body: {
      passed: boolean;
      evaluationReference: string;
      score?: number | null;
      actor?: string;
      evaluatedAt?: string;
    };
  }>('/provider-routing/models/:modelKey/evaluation', {
    schema: {
      params: {
        type: 'object',
        required: ['modelKey'],
        properties: { modelKey: { type: 'string', minLength: 1, maxLength: 200 } },
      },
      body: {
        type: 'object',
        required: ['passed', 'evaluationReference'],
        additionalProperties: false,
        properties: {
          passed: { type: 'boolean' },
          evaluationReference: { type: 'string', minLength: 1, maxLength: 500 },
          score: { type: ['number', 'null'], minimum: 0, maximum: 1 },
          actor: { type: 'string', minLength: 1, maxLength: 120 },
          evaluatedAt: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const model = await store.recordModelEvaluation(request.params.modelKey, {
        ...request.body,
        evaluatedAt: parseOptionalDate(request.body.evaluatedAt, 'evaluatedAt'),
      });
      return { model, enablement: validateModelEnablement(model) };
    } catch (error) {
      return handleRoutingError(reply, error);
    }
  });

  app.post<{
    Params: { modelKey: string };
    Body?: { actor?: string };
  }>('/provider-routing/models/:modelKey/enable', {
    schema: {
      params: {
        type: 'object',
        required: ['modelKey'],
        properties: { modelKey: { type: 'string', minLength: 1, maxLength: 200 } },
      },
      body: {
        type: ['object', 'null'],
        additionalProperties: false,
        properties: {
          actor: { type: 'string', minLength: 1, maxLength: 120 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const model = await store.setModelEnabled(
        request.params.modelKey,
        true,
        request.body?.actor,
      );
      return { model, enablement: validateModelEnablement(model) };
    } catch (error) {
      return handleRoutingError(reply, error);
    }
  });

  app.post<{
    Params: { modelKey: string };
    Body?: { actor?: string };
  }>('/provider-routing/models/:modelKey/disable', {
    schema: {
      params: {
        type: 'object',
        required: ['modelKey'],
        properties: { modelKey: { type: 'string', minLength: 1, maxLength: 200 } },
      },
      body: {
        type: ['object', 'null'],
        additionalProperties: false,
        properties: {
          actor: { type: 'string', minLength: 1, maxLength: 120 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const model = await store.setModelEnabled(
        request.params.modelKey,
        false,
        request.body?.actor,
      );
      return { model, enablement: validateModelEnablement(model) };
    } catch (error) {
      return handleRoutingError(reply, error);
    }
  });

  app.put<{
    Params: { provider: string };
    Body: {
      state: ProviderHealthState;
      reason?: string | null;
      actor?: string;
      now?: string;
    };
  }>('/provider-routing/providers/:provider/health', {
    schema: {
      params: {
        type: 'object',
        required: ['provider'],
        properties: { provider: { type: 'string', pattern: providerPattern } },
      },
      body: {
        type: 'object',
        required: ['state'],
        additionalProperties: false,
        properties: {
          state: { type: 'string', enum: providerHealthStates },
          reason: { type: ['string', 'null'], maxLength: 500 },
          actor: { type: 'string', minLength: 1, maxLength: 120 },
          now: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const health = await store.setProviderHealth(request.params.provider, {
        ...request.body,
        now: parseOptionalDate(request.body.now, 'now'),
      });
      return { health };
    } catch (error) {
      return handleRoutingError(reply, error);
    }
  });

  app.get('/provider-routing/providers/health', async () => {
    const providers = await store.listProviderHealth();
    return { providers };
  });

  app.post<{
    Body: {
      jiraKey: string;
      run: number;
      stepNumber: number;
      role: RoutingRole;
      workType?: string | null;
      requestedTier?: RoutingTier;
      requestedEffort?: RoutingEffort;
      securitySensitive?: boolean;
      billingChoice?: RoutingBillingChoice | null;
      implementerActualProvider?: string | null;
      project?: {
        confidential?: boolean;
        permittedProviders?: string[] | null;
      } | null;
      excludeProviders?: string[];
      excludeModelKeys?: string[];
      now?: string;
    };
  }>('/provider-routing/resolve', {
    schema: {
      body: {
        type: 'object',
        required: ['jiraKey', 'run', 'stepNumber', 'role'],
        additionalProperties: false,
        properties: {
          jiraKey: { type: 'string', pattern: jiraKeyPattern },
          run: { type: 'integer', minimum: 1, maximum: 2_147_483_647 },
          stepNumber: { type: 'integer', minimum: 1, maximum: 11 },
          role: { type: 'string', enum: routingRoles },
          workType: { type: ['string', 'null'], maxLength: 100 },
          requestedTier: { type: 'string', enum: routingTiers },
          requestedEffort: { type: 'string', enum: routingEfforts },
          securitySensitive: { type: 'boolean' },
          billingChoice: { type: ['string', 'null'], enum: [...routingBillingChoices, null] },
          implementerActualProvider: { type: ['string', 'null'], maxLength: 100 },
          project: {
            type: ['object', 'null'],
            additionalProperties: false,
            properties: {
              confidential: { type: 'boolean' },
              permittedProviders: {
                type: ['array', 'null'],
                maxItems: 50,
                items: { type: 'string', pattern: providerPattern },
              },
            },
          },
          excludeProviders: {
            type: 'array',
            maxItems: 50,
            items: { type: 'string', pattern: providerPattern },
          },
          excludeModelKeys: {
            type: 'array',
            maxItems: 100,
            items: { type: 'string', minLength: 1, maxLength: 200 },
          },
          now: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const result = await store.resolveAndStartSession({
        ...request.body,
        now: parseOptionalDate(request.body.now, 'now'),
      });
      return result;
    } catch (error) {
      return handleRoutingError(reply, error);
    }
  });

  app.post<{
    Params: { sessionId: string };
    Body: {
      trigger: EscalationTrigger;
      failureContext: string;
      completedWork?: string;
      nextInstructions?: string;
      maxRounds?: number;
      actor?: string;
      now?: string;
    };
  }>('/provider-routing/sessions/:sessionId/escalate', {
    schema: {
      params: {
        type: 'object',
        required: ['sessionId'],
        properties: { sessionId: { type: 'string', minLength: 1, maxLength: 120 } },
      },
      body: {
        type: 'object',
        required: ['trigger', 'failureContext'],
        additionalProperties: false,
        properties: {
          trigger: { type: 'string', enum: escalationTriggers },
          failureContext: { type: 'string', minLength: 1, maxLength: 2000 },
          completedWork: { type: 'string', maxLength: 2000 },
          nextInstructions: { type: 'string', maxLength: 2000 },
          maxRounds: { type: 'integer', minimum: 1, maximum: 3 },
          actor: { type: 'string', minLength: 1, maxLength: 120 },
          now: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const result = await store.escalateSession(request.params.sessionId, {
        ...request.body,
        now: parseOptionalDate(request.body.now, 'now'),
      });
      return result;
    } catch (error) {
      return handleRoutingError(reply, error);
    }
  });

  app.get<{
    Params: { jiraKey: string; run: string };
  }>('/runs/:jiraKey/:run/provider-routing', {
    schema: {
      params: {
        type: 'object',
        required: ['jiraKey', 'run'],
        properties: {
          jiraKey: { type: 'string', pattern: jiraKeyPattern },
          run: { type: 'string', pattern: '^[1-9][0-9]{0,9}$' },
        },
      },
    },
  }, async (request, reply) => {
    const runNumber = Number(request.params.run);
    if (runNumber > 2_147_483_647) {
      return reply.code(400).send({ error: 'invalid-input', message: 'Run number is out of range' });
    }
    return store.getRunRoutingState(request.params.jiraKey, runNumber);
  });

  app.get<{
    Querystring: { jiraKey?: string; run?: string };
  }>('/provider-routing/interventions', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          jiraKey: { type: 'string', pattern: jiraKeyPattern },
          run: { type: 'string', pattern: '^[1-9][0-9]{0,9}$' },
        },
      },
    },
  }, async (request, reply) => {
    const runNumber = request.query.run !== undefined ? Number(request.query.run) : undefined;
    if (runNumber !== undefined && !request.query.jiraKey) {
      return reply.code(400).send({
        error: 'invalid-input',
        message: 'jiraKey is required when filtering interventions by run',
      });
    }
    if (runNumber !== undefined && runNumber > 2_147_483_647) {
      return reply.code(400).send({ error: 'invalid-input', message: 'Run number is out of range' });
    }
    const interventions = await store.listHumanInterventions(request.query.jiraKey, runNumber);
    return { interventions };
  });
}
