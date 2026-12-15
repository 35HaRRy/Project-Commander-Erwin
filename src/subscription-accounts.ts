import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import {
  parseAgentConnectionValidationConfig,
  validateAgentConnections,
  type AgentConnectionInput,
} from './acp-validation.js';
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
}

const credentialPattern = [
  /\b(?:api[-_]?key|access[-_]?token|auth[-_]?token|secret|password|credential)\s*[:=]\s*[^\s,;"']{4,}/i,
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

function assertCredentialFree(input: SubscriptionConnectionInput): void {
  const values = [input.command, input.workspace, ...(input.args ?? [])];
  if (values.some(containsCredentialMaterial)) {
    throw new SubscriptionAccountError(
      'Connection configuration cannot contain credential material; use the provider-managed sign-in flow or process environment instead.',
      400,
      'credential-material-rejected',
    );
  }
}

function parseConnectInput(body: unknown): SubscriptionConnectionInput {
  const candidate = isObject(body) ? { ...body, id: 'operator-connection' } : body;
  const parsed = parseAgentConnectionValidationConfig({ connections: [candidate] }).connections[0];
  const input: SubscriptionConnectionInput = {
    provider: parsed.provider,
    accountAlias: parsed.accountAlias,
    ...(parsed.command !== undefined && { command: parsed.command }),
    ...(parsed.args !== undefined && { args: parsed.args }),
    ...(parsed.workspace !== undefined && { workspace: parsed.workspace }),
    billing: parsed.billing,
  };
  assertCredentialFree(input);
  return input;
}

async function defaultValidate(input: AgentConnectionInput): Promise<ValidationConnection> {
  const report = await validateAgentConnections({ connections: [input] });
  const [result] = report.connections;
  if (!result) throw new Error('Provider validation returned no connection result');
  return result;
}

function errorReply(error: unknown, reply: { code: (status: number) => { send: (body: unknown) => unknown } }) {
  if (error instanceof SubscriptionAccountError) {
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
  const validate = options.validateConnection ?? defaultValidate;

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
    accounts: await store.list(request.query.includeDisconnected === 'true'),
  }));

  app.post<{ Body: unknown }>('/subscription-accounts', {
    schema: {
      body: {
        type: 'object',
        required: ['provider', 'accountAlias', 'billing'],
        additionalProperties: false,
        properties: {
          provider: { type: 'string', enum: ['claude-code', 'codex'] },
          accountAlias: { type: 'string', minLength: 1, maxLength: 200 },
          command: { type: 'string', minLength: 1, maxLength: 1000 },
          args: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 500 } },
          workspace: { type: 'string', minLength: 1, maxLength: 2000 },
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
    try {
      input = parseConnectInput(request.body);
    } catch (error) {
      return errorReply(error, reply);
    }
    const accountId = await store.accountIdFor(input.provider, input.accountAlias);
    const result = await validate(connectionInputForValidation(accountId, input));
    const account = await store.upsertValidation(accountId, input, result);
    return reply.code(201).send(account);
  });

  app.post<{ Params: { accountId: string } }>('/subscription-accounts/:accountId/test', {
    schema: { params: accountIdSchema },
  }, async (request, reply) => {
    const input = await store.readForValidation(request.params.accountId);
    if (!input) return reply.code(404).send({ message: 'Subscription account not found' });
    if (await store.connectionState(request.params.accountId) === 'disconnected') {
      return reply.code(409).send({ message: 'Disconnected accounts must be reconnected before testing' });
    }
    const result = await validate(input);
    return store.recordValidation(request.params.accountId, result);
  });

  app.post<{ Params: { accountId: string }; Body: { methodId?: string } }>(
    '/subscription-accounts/:accountId/sign-in',
    {
      schema: {
        params: accountIdSchema,
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            methodId: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
      },
      preValidation: async (request) => {
        if (request.body === undefined) request.body = {};
      },
    },
    async (request, reply) => {
      const input = await store.readForValidation(request.params.accountId);
      if (!input) return reply.code(404).send({ message: 'Subscription account not found' });
      if (await store.connectionState(request.params.accountId) === 'disconnected') {
        return reply.code(409).send({ message: 'Disconnected accounts must be reconnected before provider sign-in' });
      }
      const providerAuthentication = await authenticateProviderConnection(input, {
        ...(request.body.methodId && { methodId: request.body.methodId }),
      });
      if (providerAuthentication.status !== 'completed') {
        return reply.code(409).send({ providerAuthentication });
      }
      const result = await validate(input);
      const account = await store.recordValidation(request.params.accountId, result);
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
      const input = await store.readForValidation(request.params.accountId);
      if (!input) return reply.code(404).send({ message: 'Subscription account not found' });
      const account = await store.disconnect(
        request.params.accountId,
        request.body.actor.trim(),
        request.body.reason?.trim(),
      );
      const providerSignOut = await signOutProviderConnection(input);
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
          additionalProperties: false,
          properties: {
            actor: actorSchema,
            reason: { type: 'string', minLength: 1, maxLength: 500 },
          },
        },
      },
    },
    async (request, reply) => {
      const result = await store.remove(
        request.params.accountId,
        request.query.actor?.trim() || 'local-operator',
        request.query.reason?.trim(),
      );
      if (!result) return reply.code(404).send({ message: 'Subscription account not found' });
      return result;
    },
  );
}
