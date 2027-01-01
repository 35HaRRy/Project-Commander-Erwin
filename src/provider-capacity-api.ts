import {hasGlobalPermission} from './auth.js';
import {readProviderFallbackSettings,changeProviderFallbackSettings} from './provider-fallback-store.js';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import {
  capacityBillingChoices,
  capacitySources,
  ProviderCapacityInputError,
  weeklyPaceDecisions,
  workPriorities,
  type CapacityBillingChoice,
  type CapacitySource,
  type FallbackCandidate,
  type WeeklyPaceDecision,
  type WorkPriority,
} from './provider-capacity';
import { grantTaskPaidConsent, previewTaskPaidCost, type PaidConsentInput } from './provider-capacity-admission.js';
import { pgProviderCapacityStore } from './provider-capacity-store';

export interface ProviderCapacityApiOptions {
  pool: Pool;
}

const providerPattern = '^[a-zA-Z0-9][a-zA-Z0-9:_-]{0,99}$';
const jiraKeyPattern = '^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$';
const tokenCount = { type: 'integer', minimum: 0, maximum: 1_000_000_000_000 };

const fallbackCandidateSchema = {
  type: 'object',
  required: ['provider', 'model', 'billingChoice'],
  additionalProperties: false,
  properties: {
    provider: { type: 'string', pattern: providerPattern },
    model: { type: 'string', minLength: 1, maxLength: 120 },
    billingChoice: { type: 'string', enum: capacityBillingChoices },
    free: { type: 'boolean' },
    accountAlias: { type: 'string', minLength: 1, maxLength: 120 },
  },
};

export async function registerProviderCapacityApi(
  app: FastifyInstance,
  options: ProviderCapacityApiOptions,
): Promise<void> {
  const store = pgProviderCapacityStore(options.pool);

  app.get('/api/dashboard/provider-fallback-settings', async (request,reply)=>{
    if(request.auth?.kind!=='user'||!hasGlobalPermission(request.auth,'admin'))return reply.code(403).send({message:'Global human administrator required'});
    return readProviderFallbackSettings(options.pool);
  });
  app.put<{Body:{expectedRevision:number;mode:string;candidates:unknown[]}}>('/api/dashboard/provider-fallback-settings',{
    schema:{body:{type:'object',additionalProperties:false,required:['expectedRevision','mode','candidates'],properties:{
      expectedRevision:{type:'integer',minimum:0},mode:{type:'string',enum:['new-run','controlled','automatic']},candidates:{type:'array',maxItems:12,items:{type:'object',additionalProperties:false,required:['role','adapter','model','accountAlias'],properties:{role:{type:'string',enum:['planner','implementer']},adapter:{type:'string',enum:['claude-code','codex']},model:{type:'string',minLength:1,maxLength:120},accountAlias:{type:'string',minLength:1,maxLength:120}}}}
    }}}
  },async (request,reply)=>{
    if(request.auth?.kind!=='user'||!hasGlobalPermission(request.auth,'admin'))return reply.code(403).send({message:'Global human administrator required'});
    const {expectedRevision,mode,candidates}=request.body;
    try{const result=await changeProviderFallbackSettings(options.pool,{mode,candidates},expectedRevision,request.auth);return result??reply.code(409).send({message:'Settings changed or candidate is not a verified subscription assignment; reload and review.'});}
    catch(error){if(error instanceof Error && ['Invalid fallback settings','Invalid fallback candidate','Duplicate fallback candidate'].includes(error.message))return reply.code(400).send({message:error.message});throw error;}
  });

  app.get<{ Querystring: Omit<PaidConsentInput,'approvedAdditionalCostMicros'> }>('/provider-capacity/task-paid-estimate', {
    schema: {querystring:{type:'object',additionalProperties:false,required:['jiraKey','run','adapter','model','accountAlias'],properties:{
      jiraKey:{type:'string',pattern:jiraKeyPattern},run:{type:'integer',minimum:1,maximum:2147483647},adapter:{type:'string',enum:['claude-code','codex']},
      model:{type:'string',minLength:1,maxLength:120},accountAlias:{type:'string',minLength:1,maxLength:120},
    }}},
  }, async (request,reply)=>{
    if(request.auth?.kind!=='user')return reply.code(403).send({message:'Verified human required'});
    const estimate=await previewTaskPaidCost(options.pool,request.query,request.auth);
    return estimate?reply.code(200).send(estimate):reply.code(404).send({message:'Task paid estimate unavailable'});
  });

  app.post<{ Body: PaidConsentInput }>('/provider-capacity/task-paid-consents', {
    schema: { body: {type:'object', additionalProperties:false,
      required:['jiraKey','run','adapter','model','accountAlias','approvedAdditionalCostMicros'],
      properties: {
        jiraKey:{type:'string',pattern:jiraKeyPattern}, run:{type:'integer', minimum:1, maximum:2147483647},
        adapter:{type:'string',enum:['claude-code','codex']}, model:{type:'string',minLength:1,maxLength:120},
        accountAlias:{type:'string',minLength:1,maxLength:120},
        approvedAdditionalCostMicros:{type:'integer',minimum:1,maximum:1_000_000_000_000_000},
      },
    } },
  }, async (request, reply) => {
    // Task Project admin route auth and fresh session/CSRF are required by registerAuthGuard.
    // Service tokens and client-supplied actor strings can never approve paid usage.
    if (request.auth?.kind !== 'user') return reply.code(403).send({message:'Fresh verified human consent required'});
    const grant = await grantTaskPaidConsent(options.pool, request.body, request.auth);
    return grant ? reply.code(201).send(grant) : reply.code(409).send({message:'Task budget, current account, model eligibility or matching consent unavailable'});
  });

  app.put<{
    Params: { provider: string };
    Body: {
      billingChoice: CapacityBillingChoice;
      quotaSource?: CapacitySource;
      reliableLocalUsage?: boolean;
      fiveHourLimitTokens: number;
      fiveHourUsedTokens?: number;
      fiveHourWindowStartedAt?: string;
      fiveHourResetAt?: string;
      weeklyLimitTokens: number;
      weeklyUsedTokens?: number;
      weekStartedAt?: string;
      weeklyResetAt?: string;
      paceBufferPercent?: number;
      now?: string;
    };
  }>('/provider-capacity/providers/:provider', {
    schema: {
      params: {
        type: 'object',
        required: ['provider'],
        properties: { provider: { type: 'string', pattern: providerPattern } },
      },
      body: {
        type: 'object',
        required: ['billingChoice', 'fiveHourLimitTokens', 'weeklyLimitTokens'],
        additionalProperties: false,
        properties: {
          billingChoice: { type: 'string', enum: capacityBillingChoices },
          quotaSource: { type: 'string', enum: capacitySources },
          reliableLocalUsage: { type: 'boolean' },
          fiveHourLimitTokens: tokenCount,
          fiveHourUsedTokens: tokenCount,
          fiveHourWindowStartedAt: { type: 'string', minLength: 1, maxLength: 64 },
          fiveHourResetAt: { type: 'string', minLength: 1, maxLength: 64 },
          weeklyLimitTokens: tokenCount,
          weeklyUsedTokens: tokenCount,
          weekStartedAt: { type: 'string', minLength: 1, maxLength: 64 },
          weeklyResetAt: { type: 'string', minLength: 1, maxLength: 64 },
          paceBufferPercent: { type: 'integer' },
          now: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const summary = await store.configureProvider({
        provider: request.params.provider,
        ...request.body,
      });
      return reply.code(200).send(summary);
    } catch (error) {
      if (error instanceof ProviderCapacityInputError) {
        return reply.code(400).send({ message: error.message });
      }
      throw error;
    }
  });

  app.post<{
    Params: { provider: string };
    Body: {
      fiveHourLimitTokens?: number;
      fiveHourUsedTokens?: number;
      fiveHourRemainingTokens?: number;
      fiveHourResetAt: string;
      weeklyLimitTokens?: number;
      weeklyUsedTokens?: number;
      weeklyRemainingTokens?: number;
      weeklyResetAt: string;
      recordedAt?: string;
    };
  }>('/provider-capacity/providers/:provider/quota-reading', {
    schema: {
      params: {
        type: 'object',
        required: ['provider'],
        properties: { provider: { type: 'string', pattern: providerPattern } },
      },
      body: {
        type: 'object',
        required: ['fiveHourResetAt', 'weeklyResetAt'],
        additionalProperties: false,
        properties: {
          fiveHourLimitTokens: tokenCount,
          fiveHourUsedTokens: tokenCount,
          fiveHourRemainingTokens: tokenCount,
          fiveHourResetAt: { type: 'string', minLength: 1, maxLength: 64 },
          weeklyLimitTokens: tokenCount,
          weeklyUsedTokens: tokenCount,
          weeklyRemainingTokens: tokenCount,
          weeklyResetAt: { type: 'string', minLength: 1, maxLength: 64 },
          recordedAt: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const summary = await store.recordQuotaReading({
        provider: request.params.provider,
        ...request.body,
      });
      if (!summary) return reply.code(404).send({ message: 'Provider capacity policy not found' });
      return reply.code(200).send(summary);
    } catch (error) {
      if (error instanceof ProviderCapacityInputError) {
        return reply.code(400).send({ message: error.message });
      }
      throw error;
    }
  });

  app.post<{
    Params: { provider: string };
    Body: {
      scope?: 'five-hour' | 'weekly';
      resetAt: string;
      stepCheckId?: string;
      spentTokens?: number;
      reason?: string;
      now?: string;
    };
  }>('/provider-capacity/providers/:provider/limit-error', {
    schema: {
      params: {
        type: 'object',
        required: ['provider'],
        properties: { provider: { type: 'string', pattern: providerPattern } },
      },
      body: {
        type: 'object',
        required: ['resetAt'],
        additionalProperties: false,
        properties: {
          scope: { type: 'string', enum: ['five-hour', 'weekly'] },
          resetAt: { type: 'string', minLength: 1, maxLength: 64 },
          stepCheckId: { type: 'string', minLength: 1, maxLength: 120 },
          spentTokens: { type: 'integer', minimum: 0 },
          reason: { type: 'string', minLength: 1, maxLength: 500 },
          now: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const result = await store.recordLimitError({
        provider: request.params.provider,
        ...request.body,
      });
      if (!result) return reply.code(404).send({ message: 'Provider capacity policy not found' });
      return reply.code(200).send(result);
    } catch (error) {
      if (error instanceof ProviderCapacityInputError) {
        return reply.code(400).send({ message: error.message });
      }
      throw error;
    }
  });

  app.post<{
    Body: {
      budgetReservationId: string;
      jiraKey: string;
      run: number;
      stepNumber: number;
      provider: string;
      model?: string;
      billingChoice?: CapacityBillingChoice;
      estimatedTokens: number;
      priority?: WorkPriority;
      role?: 'planner' | 'implementer' | 'reviewer';
      implementerProvider?: string;
      permittedProviders?: string[];
      confidential?: boolean;
      fallbackCandidates?: FallbackCandidate[];
      now?: string;
    };
  }>('/provider-capacity/check', {
    schema: {
      body: {
        type: 'object',
        required: ['budgetReservationId', 'jiraKey', 'run', 'stepNumber', 'provider', 'estimatedTokens'],
        additionalProperties: false,
        properties: {
          budgetReservationId: { type: 'string', minLength: 1, maxLength: 128 },
          jiraKey: { type: 'string', pattern: jiraKeyPattern },
          run: { type: 'integer', minimum: 1, maximum: 2_147_483_647 },
          stepNumber: { type: 'integer', minimum: 1, maximum: 11 },
          provider: { type: 'string', pattern: providerPattern },
          model: { type: 'string', minLength: 1, maxLength: 120 },
          billingChoice: { type: 'string', enum: capacityBillingChoices },
          estimatedTokens: tokenCount,
          priority: { type: 'string', enum: workPriorities },
          role: { type: 'string', enum: ['planner', 'implementer', 'reviewer'] },
          implementerProvider: { type: 'string', pattern: providerPattern },
          permittedProviders: {
            type: 'array',
            maxItems: 50,
            items: { type: 'string', pattern: providerPattern },
          },
          confidential: { type: 'boolean' },
          fallbackCandidates: {
            type: 'array',
            maxItems: 20,
            items: fallbackCandidateSchema,
          },
          now: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const result = await store.checkStepCapacity(request.body);
      const code = result.status === 'allowed' || result.status === 'fallback' ? 200 : 409;
      return reply.code(code).send(result);
    } catch (error) {
      if (error instanceof ProviderCapacityInputError) {
        return reply.code(400).send({ message: error.message });
      }
      throw error;
    }
  });

  app.post<{
    Params: { stepCheckId: string };
    Body: {
      actualTokens: number;
      now?: string;
    };
  }>('/provider-capacity/steps/:stepCheckId/complete', {
    schema: {
      params: {
        type: 'object',
        required: ['stepCheckId'],
        properties: { stepCheckId: { type: 'string', minLength: 1, maxLength: 128 } },
      },
      body: {
        type: 'object',
        required: ['actualTokens'],
        additionalProperties: false,
        properties: {
          actualTokens: tokenCount,
          now: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const result = await store.completeStepUsage({
        stepCheckId: request.params.stepCheckId,
        ...request.body,
      });
      if (!result) return reply.code(404).send({ message: 'Capacity step check not found' });
      return reply.code(200).send(result);
    } catch (error) {
      if (error instanceof ProviderCapacityInputError) {
        return reply.code(400).send({ message: error.message });
      }
      throw error;
    }
  });

  app.post<{
    Params: { provider: string };
    Body: {
      decision: WeeklyPaceDecision;
      actor: string;
      reason?: string;
      now?: string;
    };
  }>('/provider-capacity/providers/:provider/pace-decision', {
    schema: {
      params: {
        type: 'object',
        required: ['provider'],
        properties: { provider: { type: 'string', pattern: providerPattern } },
      },
      body: {
        type: 'object',
        required: ['decision', 'actor'],
        additionalProperties: false,
        properties: {
          decision: { type: 'string', enum: weeklyPaceDecisions },
          actor: { type: 'string', minLength: 1, maxLength: 200 },
          reason: { type: 'string', minLength: 1, maxLength: 500 },
          now: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const result = await store.recordPaceDecision({
        provider: request.params.provider,
        ...request.body,
      });
      if (!result) return reply.code(404).send({ message: 'Provider capacity policy not found' });
      return reply.code(200).send(result);
    } catch (error) {
      if (error instanceof ProviderCapacityInputError) {
        return reply.code(400).send({ message: error.message });
      }
      throw error;
    }
  });

  app.post<{
    Body: {
      provider: string;
      nextWeekStartedAt: string;
      nextWeeklyResetAt?: string;
      trigger?: string;
      actor?: string;
      now?: string;
    };
  }>('/provider-capacity/pace-resets', {
    schema: {
      body: {
        type: 'object',
        required: ['provider', 'nextWeekStartedAt'],
        additionalProperties: false,
        properties: {
          provider: { type: 'string', pattern: providerPattern },
          nextWeekStartedAt: { type: 'string', minLength: 1, maxLength: 64 },
          nextWeeklyResetAt: { type: 'string', minLength: 1, maxLength: 64 },
          trigger: { type: 'string', minLength: 1, maxLength: 100 },
          actor: { type: 'string', minLength: 1, maxLength: 200 },
          now: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const result = await store.resetWeeklyPace(request.body);
      if (!result) return reply.code(404).send({ message: 'Provider capacity policy not found' });
      return reply.code(result.duplicate ? 200 : 201).send(result);
    } catch (error) {
      if (error instanceof ProviderCapacityInputError) {
        return reply.code(400).send({ message: error.message });
      }
      throw error;
    }
  });

  app.get<{
    Querystring: { provider?: string; now?: string };
  }>('/provider-capacity/overview', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          provider: { type: 'string', pattern: providerPattern },
          now: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    },
  }, async (request, reply) => {
    try {
      const overview = await store.readOverview(request.query.provider, request.query.now);
      return reply.code(200).send(overview);
    } catch (error) {
      if (error instanceof ProviderCapacityInputError) {
        return reply.code(400).send({ message: error.message });
      }
      throw error;
    }
  });
}
