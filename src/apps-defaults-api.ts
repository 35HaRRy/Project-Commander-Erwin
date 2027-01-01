import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { Pool } from 'pg';
import { hasGlobalPermission, hasProjectPermission } from './auth';
import { parseAppsPolicy } from './apps-defaults';
import { AppsPolicyError, pgAppsDefaultsStore, type AppsCandidate, type AppsDefaultsStore } from './apps-defaults-store';

function candidate(raw: unknown, write: boolean): { candidate: AppsCandidate; revision?: string; confirmed?: boolean } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AppsPolicyError('Invalid Apps policy request.');
  const body = raw as Record<string, unknown>;
  if (Object.keys(body).some(k => !['policy', 'restoreVersion', 'restoreDefaults', ...(write ? ['revision', 'confirmed'] : [])].includes(k))
    || ['policy','restoreVersion','restoreDefaults'].filter(key => key in body).length !== 1) throw new AppsPolicyError('Specify one policy or restore revision.');
  let value: AppsCandidate;
  try {
    value = 'policy' in body ? { policy: parseAppsPolicy(body.policy) }
      : typeof body.restoreVersion === 'string' ? { restoreVersion: body.restoreVersion }
        : body.restoreDefaults === true ? { restoreDefaults: true }
          : (() => { throw new AppsPolicyError('Invalid restore revision.'); })();
  } catch {
    throw new AppsPolicyError('Invalid Apps policy or restore revision.');
  }
  if (write && (typeof body.revision !== 'string' || body.confirmed !== true)) throw new AppsPolicyError('Exact preview confirmation required.');
  return { candidate: value, revision: typeof body.revision === 'string' ? body.revision : undefined, confirmed: body.confirmed === true };
}

function authorized(request: FastifyRequest, key: string, write: boolean) {
  // Even deployments with other unauthenticated fixtures cannot apply changes.
  const principal = request.auth;
  if (!principal || (write && principal.kind !== 'user')) return false;
  return key ? hasProjectPermission(principal, write ? 'admin' : 'viewer', key)
    : hasGlobalPermission(principal, write ? 'admin' : 'viewer');
}

async function respond(reply: FastifyReply, fn: () => Promise<unknown>) {
  try { return await fn(); } catch (error) {
    if (error instanceof AppsPolicyError) return reply.code(error.statusCode).send({ message: error.message });
    throw error;
  }
}

export async function registerAppsDefaultsApi(app: FastifyInstance, options: { pool?: Pool; store?: AppsDefaultsStore }) {
  const store = options.store ?? pgAppsDefaultsStore(options.pool!);
  for (const path of ['/api/dashboard/apps-defaults', '/api/dashboard/apps-defaults/projects/:projectKey']) {
    const keyOf = (request: FastifyRequest) => (request.params as {projectKey?: string})?.projectKey ?? '';
    app.get(path, async (request, reply) => {
      const key = keyOf(request);
      if (!authorized(request, key, false)) return reply.code(403).send({message:'Apps policy access denied.'});
      return respond(reply, () => store.read(key));
    });
    app.post(path + '/preview', async (request, reply) => {
      const key = keyOf(request);
      if (!authorized(request, key, true)) return reply.code(403).send({message:'Human administrator required.'});
      return respond(reply, () => store.preview(key, candidate(request.body, false).candidate, request.auth!.actor));
    });
    app.put(path, async (request, reply) => {
      const key = keyOf(request);
      if (!authorized(request, key, true)) return reply.code(403).send({message:'Human administrator required.'});
      return respond(reply, async () => {
        const value = candidate(request.body, true);
        return store.apply(key, value.candidate, {
          revision: value.revision!, confirmed: value.confirmed!, actor: request.auth!.actor,
        });
      });
    });
  }
}
