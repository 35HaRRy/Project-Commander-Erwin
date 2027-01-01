import { hasProjectPermission } from './auth.js';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import {
  providerProfiles,
  parseAgentConnectionValidationConfig,
  validateAgentConnections,
  type AgentConnectionInput,
} from './acp-validation.js';
import {
  AdapterLaunchPolicyError,
  adapterLaunchPolicyFromEnv,
  resolveAdapterLaunch,
  inspectLegacyCredentialHome,
  validateAdapterLaunchInput,
  type AdapterLaunchPolicy,
} from './adapter-launch-policy.js';
import {
  authenticateProviderConnection,
  signOutProviderConnection,
} from './subscription-auth.js';
import {
  connectionInputForValidation,
  pgSubscriptionStore,
  SubscriptionAccountError,
  type SubscriptionConnectionInput,
} from './subscription-store.js';

type ValidationConnection = Awaited<ReturnType<typeof validateAgentConnections>>['connections'][number];
type ValidateConnection = (input: AgentConnectionInput) => Promise<ValidationConnection>;

export interface SubscriptionAccountRoutesOptions {
  pool: Pool;
  validateConnection?: ValidateConnection;
  launchPolicy?: AdapterLaunchPolicy;
}

const credentialPattern = [
  /\b(?:api[-_]?key|access[-_]?token|auth[-_]?token|secret|password|credential|token)\s*[:=]\s*[^\s,;"']{4,}/i,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\b(?:sk|pk|ghp|gho|ghu|ghs|ghr|xox[baprs]|AKIA|ASIA)[-_][A-Za-z0-9_=-]{8,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{8,}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/,
];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function containsCredentialMaterial(value: string | undefined): boolean {
  return value !== undefined && credentialPattern.some((pattern) => pattern.test(value));
}

function isSensitiveOption(value: string): boolean {
  if (!/^-{1,2}\S/.test(value)) return false;
  const name = value.replace(/^-{1,2}/, '').split('=', 1)[0].toLowerCase().replaceAll('_', '-');
  return /(?:^|-)(api-key|access-token|auth-token|secret|password|credentials?|token)(?:-|$)/.test(name);
}

function userControlledStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(userControlledStrings);
  if (isObject(value)) return Object.values(value).flatMap(userControlledStrings);
  return [];
}

function assertCredentialFree(input: SubscriptionConnectionInput): void {
  if (userControlledStrings(input).some(containsCredentialMaterial) || (input.args ?? []).some(isSensitiveOption)) {
    throw new SubscriptionAccountError(
      'Connection configuration cannot contain credential material; use the provider-managed sign-in flow or process environment instead.',
      400,
      'credential-material-rejected',
    );
  }
}

function requiredActor(body: unknown): string {
  if (!isObject(body) || typeof body.actor !== 'string' || !body.actor.trim()) {
    throw new SubscriptionAccountError('Operator actor is required for this consequential account action.', 400, 'actor-required');
  }
  const actor = body.actor.trim();
  if (containsCredentialMaterial(actor)) {
    throw new SubscriptionAccountError('Actor cannot contain credential material.', 400, 'credential-material-rejected');
  }
  return actor;
}

function assertSupplementalTextCredentialFree(...values: Array<string | undefined>): void {
  if (values.some(containsCredentialMaterial)) {
    throw new SubscriptionAccountError('Request text cannot contain credential material.', 400, 'credential-material-rejected');
  }
}

function parseConnectInput(body: unknown, policy: AdapterLaunchPolicy): SubscriptionConnectionInput {
  const candidate = isObject(body) ? { ...body, id: 'operator-connection' } : body;
  if (isObject(candidate)) delete candidate.actor;
  const parsed = parseAgentConnectionValidationConfig({ connections: [candidate] }).connections[0];
  const input: SubscriptionConnectionInput = {
    provider: parsed.provider,
    accountAlias: parsed.accountAlias,
    ...(parsed.command !== undefined && { command: parsed.command }),
    ...(parsed.args !== undefined && { args: parsed.args }),
    ...(parsed.workspace !== undefined && { workspace: parsed.workspace }),
    ...(parsed.configHome !== undefined && { configHome: parsed.configHome }),
    billing: parsed.billing,
  };
  assertCredentialFree(input);
  const validated = validateAdapterLaunchInput(input, policy);
  return {
    ...input,
    ...(parsed.command !== undefined || policy.providerCommands[parsed.provider] !== undefined
      ? { command: validated.command }
      : {}),
    ...(parsed.args !== undefined ? { args: validated.args } : {}),
    ...(validated.workspace !== undefined ? { workspace: validated.workspace } : {}),
    ...(validated.configHome !== undefined ? { configHome: validated.configHome } : {}),
  };
}

function defaultValidateFor(policy: AdapterLaunchPolicy): ValidateConnection {
  return async (input: AgentConnectionInput): Promise<ValidationConnection> => {
    const report = await validateAgentConnections({ connections: [input] }, { launchPolicy: policy });
    const [result] = report.connections;
    if (!result) throw new Error('Provider validation returned no connection result');
    return result;
  };
}

function errorReply(error: unknown, reply: { code: (status: number) => { send: (body: unknown) => unknown } }) {
  if (error instanceof SubscriptionAccountError || error instanceof AdapterLaunchPolicyError) {
    return reply.code(error.statusCode).send({ message: error.message, code: error.code });
  }
  if (error instanceof Error) {
    return reply.code(400).send({ message: error.message, code: 'invalid-subscription-account' });
  }
  throw error;
}

const accountIdSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    accountId: { type: 'string', format: 'uuid' },
  },
};

const actorSchema = { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' };

export async function registerSubscriptionAccounts(
  app: FastifyInstance,
  options: SubscriptionAccountRoutesOptions,
): Promise<void> {
  const store = pgSubscriptionStore(options.pool);
  const policy = options.launchPolicy ?? adapterLaunchPolicyFromEnv(process.env);
  const validate = options.validateConnection ?? defaultValidateFor(policy);
  // A verified human owns all lifecycle actions; administrators cannot impersonate owners.
  app.addHook('preHandler',async(request,reply)=>{
    if (!request.url.startsWith('/subscription-accounts')) return;
    const user=request.auth;
    if(user?.kind!=='user')return reply.code(403).send({message:'Verified human subscription owner required'});
    const params=request.params as {accountId?:string};
    if(params.accountId && !await store.owns(params.accountId,user.userId))return reply.code(404).send({message:'Subscription account not found'});
  });

  app.get<{ Querystring: { includeDisconnected?: string } }>('/subscription-accounts', {
    schema: {
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          includeDisconnected: { type: 'string', enum: ['true', 'false'] },
        },
      },
    },
  }, async (request) => ({
    accounts: await store.list(request.query.includeDisconnected === 'true',request.auth?.kind==='user'?request.auth.userId:''),
  }));

  app.get<{Params:{projectKey:string}}>('/subscription-accounts/projects/:projectKey/status',async(request,reply)=>{
    if(request.auth?.kind!=='user' || !hasProjectPermission(request.auth,'admin',request.params.projectKey))return reply.code(403).send({message:'Project administrator required'});
    return {accounts:await store.projectStatus(request.params.projectKey),priority:await store.projectPriority(request.params.projectKey)};
  });
  app.post<{Params:{projectKey:string};Body:{accountIds:string[];expectedRevision:string|null}}>('/subscription-accounts/projects/:projectKey/priority',{
    schema:{params:{type:'object',required:['projectKey'],properties:{projectKey:{type:'string',pattern:'^[A-Z][A-Z0-9_]{0,39}$'}}},body:{type:'object',required:['accountIds','expectedRevision'],additionalProperties:false,properties:{accountIds:{type:'array',maxItems:100,items:{type:'string',format:'uuid'}},expectedRevision:{anyOf:[{type:'string',format:'uuid'},{type:'null'}]}}}}
  },async(request,reply)=>{
    if(request.auth?.kind!=='user'||!hasProjectPermission(request.auth,'admin',request.params.projectKey))return reply.code(403).send({message:'Verified Project administrator required'});
    const updated=await store.changeProjectPriority(request.params.projectKey,request.body.accountIds,request.body.expectedRevision,request.auth.actor);
    return updated??reply.code(409).send({message:'Account ordering stale or outside current grants'});
  });
  app.get<{Params:{accountId:string}}>('/subscription-accounts/:accountId/consumption',{schema:{params:accountIdSchema}},async(request,reply)=>{
    if(request.auth?.kind!=='user')return reply.code(403).send({message:'Verified human owner required'});
    const usage=await store.consumption(request.params.accountId,request.auth.userId);
    return usage??reply.code(404).send({message:'Account unavailable'});
  });
  app.post<{Params:{accountId:string};Body:{mode:unknown;projectKeys:unknown;expectedRevision:string}}>('/subscription-accounts/:accountId/grant',{
    schema:{params:accountIdSchema,body:{type:'object',required:['mode','projectKeys','expectedRevision'],additionalProperties:false,properties:{mode:{type:'string',enum:['selected-projects','all-my-projects','no-project-access']},projectKeys:{type:'array',maxItems:1000,items:{type:'string',pattern:'^[A-Z][A-Z0-9_]{0,39}$'}},expectedRevision:{type:'string',format:'uuid'}}}}
  },async(request,reply)=>{
    if(request.auth?.kind!=='user')return reply.code(403).send({message:'Verified human owner required'});
    try {
      const updated=await store.changeGrant(request.params.accountId,request.auth.userId,request.auth.actor,request.body.mode,request.body.projectKeys,request.body.expectedRevision);
      return updated??reply.code(409).send({message:'Project grant unavailable, stale, or outside owner membership'});
    }catch(error){return errorReply(error,reply);}
  });

  app.post<{ Body: unknown }>('/subscription-accounts', {
    schema: {
      body: {
        type: 'object',
        required: ['provider', 'accountAlias', 'billing', 'actor'],
        additionalProperties: false,
        properties: {
          provider: { type: 'string', enum: ['claude-code', 'codex'] },
          accountAlias: { type: 'string', minLength: 1, maxLength: 200 },
          actor: actorSchema,
          command: { type: 'string', minLength: 1, maxLength: 1000 },
          args: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 500 } },
          workspace: { type: 'string', minLength: 1, maxLength: 2000 },
          configHome: { type: 'string', minLength: 1, maxLength: 2000 },
          billing: {
            type: 'object',
            required: ['choice'],
            additionalProperties: false,
            properties: {
              choice: { type: 'string', enum: ['subscription', 'paid-api'] },
              subscriptionAutomation: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  confirmed: { type: 'boolean' },
                  confirmedAt: { type: 'string', format: 'date-time' },
                  reference: { type: 'string', minLength: 1, maxLength: 1000 },
                },
              },
              paidApiOptIn: { type: 'boolean' },
              paidApiOptInAt: { type: 'string', format: 'date-time' },
            },
          },
        },
      },
    },
  }, async (request, reply) => {
    let input: SubscriptionConnectionInput;
    let actor: string;
    try {
      input = parseConnectInput(request.body, policy);
      if(!input.configHome)throw new SubscriptionAccountError('Personal account requires an explicit isolated credential directory',400,'adapter-config-home-rejected');
      actor = requiredActor(request.body);
      if (!options.validateConnection) {
        const isBareCanonical = input.command === undefined
          || input.command === providerProfiles[input.provider].defaultCommand;
        await resolveAdapterLaunch(input, policy, { verifyBinaryOnDisk: !isBareCanonical });
      }
    } catch (error) {
      return errorReply(error, reply);
    }
    if(request.auth?.kind!=='user')return reply.code(403).send({message:'Verified human subscription owner required'});
    const ownerUserId=request.auth.userId;
    try {
      const allocation=await store.withConnectionAllocation(async client=>{
        let complete=true;
        for(const home of await store.legacyCredentialHomes(client)){
          const canonical=await inspectLegacyCredentialHome(home,policy);
          if(canonical===null){complete=false;continue;}
          await store.quarantineLegacyCredentialHome(canonical,client);
        }
        return complete;
      },async client=>{
        const accountId=await store.accountIdFor(input.provider,input.accountAlias,ownerUserId,client);
        const configHome=input.configHome!;
        if(await store.configHomeInUse(input.provider,input.accountAlias,configHome,ownerUserId,client))throw new SubscriptionAccountError('Credential directory is already reserved; choose a new isolated canonical directory.',409,'credential-store-not-isolated');
        await store.reserveConfigHome(configHome,ownerUserId,input.provider,input.accountAlias,client);
        return {accountId,priorRevision:await store.connectionRevision(accountId,client)};
      });
      const result=await validate(connectionInputForValidation(allocation.accountId,input));
      const account=await store.upsertValidation(allocation.accountId,input,result,actor,allocation.priorRevision,ownerUserId);
      return reply.code(201).send(account);
    }catch(error){if(error instanceof SubscriptionAccountError||error instanceof AdapterLaunchPolicyError)return errorReply(error,reply);return reply.code(500).send({message:'Subscription connection could not be recorded'});}
  });

  app.post<{ Params: { accountId: string } }>('/subscription-accounts/:accountId/test', {
    schema: { params: accountIdSchema },
  }, async (request, reply) => {
    const input = await store.readForValidation(request.params.accountId,request.auth?.kind==='user'?request.auth.userId:'');
    if (!input) return reply.code(404).send({ message: 'Subscription account not found' });
    if (await store.connectionState(request.params.accountId) === 'disconnected') {
      return reply.code(409).send({ message: 'Disconnected accounts must be reconnected before testing' });
    }
    if (options.validateConnection) {
      try {
        validateAdapterLaunchInput(input, policy);
      } catch (error) {
        return errorReply(error, reply);
      }
    }
    const result = await validate(input);
    return store.recordValidation(request.params.accountId, result, input);
  });

  app.post<{ Params: { accountId: string }; Body: { methodId?: string; actor?: string } }>(
    '/subscription-accounts/:accountId/sign-in',
    {
      schema: {
        params: accountIdSchema,
        body: {
          type: 'object',
          required: ['actor'],
          additionalProperties: false,
          properties: {
            actor: actorSchema,
            methodId: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
      },
      preValidation: async (request) => {
        if (request.body === undefined) request.body = {};
      },
    },
    async (request, reply) => {
      const input = await store.readForValidation(request.params.accountId,request.auth?.kind==='user'?request.auth.userId:'');
      if (!input) return reply.code(404).send({ message: 'Subscription account not found' });
      if (await store.connectionState(request.params.accountId) === 'disconnected') {
        return reply.code(409).send({ message: 'Disconnected accounts must be reconnected before provider sign-in' });
      }
      let actor: string;
      try {
        actor = requiredActor(request.body);
        assertSupplementalTextCredentialFree(actor, request.body.methodId);
        await resolveAdapterLaunch(input, policy);
      } catch (error) {
        return errorReply(error, reply);
      }
      const providerAuthentication = await authenticateProviderConnection(input, {
        ...(request.body.methodId && { methodId: request.body.methodId }),
        launchPolicy: policy,
      });
      if (providerAuthentication.status !== 'completed') {
        return reply.code(409).send({ providerAuthentication });
      }
      const result = await validate(input);
      const account = await store.recordValidation(request.params.accountId, result, input, {
        action: 'subscription-sign-in',
        actor,
        detail: { accountId: request.params.accountId, provider: input.provider, accountAlias: input.accountAlias },
      });
      return { providerAuthentication, account };
    },
  );

  app.post<{ Params: { accountId: string }; Body: { actor: string; reason?: string } }>(
    '/subscription-accounts/:accountId/sign-out',
    {
      schema: {
        params: accountIdSchema,
        body: {
          type: 'object',
          required: ['actor'],
          additionalProperties: false,
          properties: {
            actor: actorSchema,
            reason: { type: 'string', minLength: 1, maxLength: 500 },
          },
        },
      },
    },
    async (request, reply) => {
      const input = await store.readForValidation(request.params.accountId,request.auth?.kind==='user'?request.auth.userId:'');
      if (!input) return reply.code(404).send({ message: 'Subscription account not found' });
      try {
        assertSupplementalTextCredentialFree(request.body.actor, request.body.reason);
      } catch (error) {
        return errorReply(error, reply);
      }
      const account = await store.disconnect(
        request.params.accountId,
        request.body.actor.trim(),
        request.body.reason?.trim(),
        'subscription-sign-out',
      );
      const providerSignOut = await signOutProviderConnection(input, { launchPolicy: policy });
      if (!account) return reply.code(404).send({ message: 'Subscription account not found' });
      return { providerSignOut, account };
    },
  );

  app.post<{ Params: { accountId: string }; Body: { actor: string; reason?: string } }>(
    '/subscription-accounts/:accountId/disconnect',
    {
      schema: {
        params: accountIdSchema,
        body: {
          type: 'object',
          required: ['actor'],
          additionalProperties: false,
          properties: {
            actor: actorSchema,
            reason: { type: 'string', minLength: 1, maxLength: 500 },
          },
        },
      },
    },
    async (request, reply) => {
      try {
        assertSupplementalTextCredentialFree(request.body.actor, request.body.reason);
      } catch (error) {
        return errorReply(error, reply);
      }
      const account = await store.disconnect(
        request.params.accountId,
        request.body.actor.trim(),
        request.body.reason?.trim(),
      );
      if (!account) return reply.code(404).send({ message: 'Subscription account not found' });
      return account;
    },
  );

  app.delete<{ Params: { accountId: string }; Querystring: { actor?: string; reason?: string } }>(
    '/subscription-accounts/:accountId',
    {
      schema: {
        params: accountIdSchema,
        querystring: {
          type: 'object',
          required: ['actor'],
          additionalProperties: false,
          properties: {
            actor: actorSchema,
            reason: { type: 'string', minLength: 1, maxLength: 500 },
          },
        },
      },
    },
    async (request, reply) => {
      let actor: string;
      try {
        actor = requiredActor(request.query);
        assertSupplementalTextCredentialFree(actor, request.query.reason);
      } catch (error) {
        return errorReply(error, reply);
      }
      const result = await store.remove(
        request.params.accountId,
        actor,
        request.query.reason?.trim(),
      );
      if (!result) return reply.code(404).send({ message: 'Subscription account not found' });
      return result;
    },
  );
}
