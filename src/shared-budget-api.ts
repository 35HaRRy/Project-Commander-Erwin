import { hasProjectPermission, projectKeyFromJiraKey } from './auth';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { type ModelCostSource, modelCostEvidenceRanks } from './model-cost';
import { BudgetInputError } from './budget';
import { steps as stepNames, type Step, type TokenPrice, type TokenUsage } from './contracts';
import { budgetBillingModes, type BudgetBillingMode } from './shared-budget';
import { pgSharedBudgetStore } from './shared-budget-store';

export interface SharedBudgetApiOptions {
  pool: Pool;
}

const accountIdPattern = '^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,127}$';
const periodMonthPattern = '^[0-9]{4}-(0[1-9]|1[0-2])$';
const jiraKeyPattern = '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$';
const microUsd = { type: 'integer', minimum: 0, maximum: 1_000_000_000_000_000 };
const tokenCount = { type: 'integer', minimum: 0, maximum: 1_000_000_000_000 };

const usageSchema = {
  type: 'object',
  required: ['inputTokens', 'outputTokens'],
  additionalProperties: false,
  properties: {
    inputTokens: tokenCount,
    outputTokens: tokenCount,
  },
};

const priceSchema = {
  type: 'object',
  required: ['inputMicrosPerMillionTokens', 'outputMicrosPerMillionTokens'],
  additionalProperties: false,
  properties: {
    inputMicrosPerMillionTokens: microUsd,
    outputMicrosPerMillionTokens: microUsd,
  },
};

export async function registerSharedBudgetApi(
  app: FastifyInstance,
  options: SharedBudgetApiOptions,
): Promise<void> {
  const store = pgSharedBudgetStore(options.pool);
  async function canSettle(request: FastifyRequest, reservationId: string): Promise<boolean> {
    // Production registers the authenticated guard on every API route. Opaque reservation IDs
    // must still be bound to the actual project, not a caller-supplied project or any-project role.
    if (!request.auth) return true;
    const {rows} = await options.pool.query<{jira_key: string}>(
      'SELECT jira_key FROM step_budget_reservations WHERE reservation_id = $1', [reservationId]);
    return Boolean(rows[0] && hasProjectPermission(request.auth, 'operator', projectKeyFromJiraKey(rows[0].jira_key)));
  }


  app.put<{
    Params: { accountId: string };
    Body: {
      scope: 'global' | 'project';
      parentAccountId?: string | null;
      ceilingMicros: number;
      bufferPercent?: number;
      stepCeilingMicros?: number | null;
      currentPeriod?: string;
      actor?: string;
    };
  }>('/budgets/accounts/:accountId', {
    schema: {
      params: {
        type: 'object',
        required: ['accountId'],
        properties: { accountId: { type: 'string', pattern: accountIdPattern } },
      },
      body: {
        type: 'object',
        required: ['scope', 'ceilingMicros'],
        additionalProperties: false,
        properties: {
          scope: { type: 'string', enum: ['global', 'project'] },
          parentAccountId: { type: ['string', 'null'], pattern: accountIdPattern },
          ceilingMicros: microUsd,
          bufferPercent: { type: 'integer' },
          stepCeilingMicros: { anyOf: [microUsd, { type: 'null' }] },
          currentPeriod: { type: 'string', pattern: periodMonthPattern },
          actor: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const account = await store.configureAccount({
        accountId: request.params.accountId,
        ...request.body,
      });
      return reply.code(200).send(account);
    } catch (error) {
      if (error instanceof BudgetInputError) return reply.code(400).send({ message: error.message });
      throw error;
    }
  });

  app.post<{
    Body: {
      jiraKey: string;
      run: number;
      stepNumber: number;
      step: Step;
      globalAccountId: string;
      projectAccountId: string;
      taskCeilingMicros?: number;
      stepCeilingMicros?: number;
      billingMode?: BudgetBillingMode;
      provider?: string;
      model?: string;
      estimatedCostMicros?: number;
      usage?: TokenUsage;
      price?: TokenPrice;
    };
  }>('/budgets/reservations', {
    schema: {
      body: {
        type: 'object',
        required: ['jiraKey', 'run', 'stepNumber', 'step', 'globalAccountId', 'projectAccountId'],
        additionalProperties: false,
        properties: {
          jiraKey: { type: 'string', pattern: jiraKeyPattern },
          run: { type: 'integer', minimum: 1, maximum: 2_147_483_647 },
          stepNumber: { type: 'integer', minimum: 1, maximum: 11 },
          step: { type: 'string', enum: stepNames },
          globalAccountId: { type: 'string', pattern: accountIdPattern },
          projectAccountId: { type: 'string', pattern: accountIdPattern },
          taskCeilingMicros: microUsd,
          stepCeilingMicros: microUsd,
          billingMode: { type: 'string', enum: budgetBillingModes },
          provider: { type: 'string', minLength: 1, maxLength: 100 },
          model: { type: 'string', minLength: 1, maxLength: 100 },
          estimatedCostMicros: microUsd,
          usage: usageSchema,
          price: priceSchema,
        },
      },
    },
  }, async (request, reply) => {
    try {
      const result = await store.reserveStep(request.body);
      const code = result.status === 'reserved' ? (result.duplicate ? 200 : 201) : 409;
      return reply.code(code).send(result);
    } catch (error) {
      if (error instanceof BudgetInputError) return reply.code(400).send({ message: error.message });
      throw error;
    }
  });

  app.post<{
    Params: { reservationId: string };
    Body: {
      actualCostMicros?: number;
      evidenceSource?: ModelCostSource;
      usage?: TokenUsage;
      price?: TokenPrice;
      terminalOutcome?: 'succeeded' | 'failed';
    };
  }>('/budgets/reservations/:reservationId/settle', {
    schema: {
      params: {
        type: 'object',
        required: ['reservationId'],
        properties: { reservationId: { type: 'string', minLength: 1, maxLength: 128 } },
      },
      body: {
        type: 'object',
        additionalProperties: false,
        properties: {
          actualCostMicros: microUsd,
          evidenceSource: { type: 'string', enum: Object.keys(modelCostEvidenceRanks) },
          usage: usageSchema,
          price: priceSchema,
          terminalOutcome: { type: 'string', enum: ['succeeded', 'failed'] },
        },
      },
    },
  }, async (request, reply) => {
    try {
      if (!await canSettle(request, request.params.reservationId)) return reply.code(404).send({message:'Budget reservation not found'});
      const result = await store.settleReservation({
        reservationId: request.params.reservationId,
        evidenceActor: request.auth?.actor,
        ...request.body,
      });
      if (!result) return reply.code(404).send({ message: 'Budget reservation not found' });
      return reply.code(200).send(result);
    } catch (error) {
      if (error instanceof BudgetInputError) return reply.code(400).send({ message: error.message });
      throw error;
    }
  });

  app.post<{Params: {reservationId: string; callId: string}; Body: {
    evidenceSource: 'provider-cost' | 'actual-tokens' | 'local-estimate';
    actualCostMicros?: number; usage?: TokenUsage;
  }}>('/budgets/reservations/:reservationId/model-calls/:callId/evidence', {
    schema: {
      params: {type: 'object', required: ['reservationId', 'callId'], properties: {
        reservationId: {type: 'string', minLength: 1, maxLength: 128},
        callId: {type: 'string', pattern: '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'},
      }},
      body: {type: 'object', additionalProperties: false, required: ['evidenceSource'], properties: {
        evidenceSource: {type: 'string', enum: ['provider-cost', 'actual-tokens', 'local-estimate']}, actualCostMicros: microUsd, usage: usageSchema,
      }},
    },
  }, async (request, reply) => {
    try {
      if (!await canSettle(request, request.params.reservationId)) return reply.code(404).send({message:'Settled model call not found'});
      const result = await store.reconcileModelCall({...request.params, ...request.body, evidenceActor: request.auth?.actor});
      return result ? reply.code(200).send(result) : reply.code(404).send({message: 'Settled model call not found'});
    } catch (error) {
      if (error instanceof BudgetInputError) return reply.code(400).send({message: error.message});
      throw error;
    }
  });

  app.post<{
    Body: {
      globalAccountId: string;
      nextPeriod: string;
      trigger?: string;
      actor?: string;
    };
  }>('/budgets/resets', {
    schema: {
      body: {
        type: 'object',
        required: ['globalAccountId', 'nextPeriod'],
        additionalProperties: false,
        properties: {
          globalAccountId: { type: 'string', pattern: accountIdPattern },
          nextPeriod: { type: 'string', pattern: periodMonthPattern },
          trigger: { type: 'string', minLength: 1, maxLength: 100 },
          actor: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const result = await store.resetMonthlyBudget(request.body);
      return reply.code(result.duplicate ? 200 : 201).send(result);
    } catch (error) {
      if (error instanceof BudgetInputError) return reply.code(400).send({ message: error.message });
      throw error;
    }
  });

  app.get<{
    Querystring: { globalAccountId: string };
  }>('/budgets/overview', {
    schema: {
      querystring: {
        type: 'object',
        required: ['globalAccountId'],
        properties: {
          globalAccountId: { type: 'string', pattern: accountIdPattern },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const overview = await store.readOverview(request.query.globalAccountId);
      if (!overview) return reply.code(404).send({ message: 'Global budget account not found' });
      return reply.code(200).send(overview);
    } catch (error) {
      if (error instanceof BudgetInputError) return reply.code(400).send({ message: error.message });
      throw error;
    }
  });
}
