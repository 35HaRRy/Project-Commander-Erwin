import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  DEFAULT_FRESH_AUTH_WINDOW_MS,
  authorizedProjectSet,
  hasAnyProjectPermission,
  hasGlobalPermission,
  hasProjectPermission,
  hasScope,
  isSessionFresh,
  projectKeyFromJiraKey,
  type AuthPrincipal,
  type AuthRole,
  type EnvServiceTokenEntry,
  type ServiceScope,
} from './auth';
import { authenticateRequest, verifyCsrfForPrincipal } from './auth-api';
import type { AuthStore } from './auth-store';

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthPrincipal;
  }
}

export interface AuthGuardOptions {
  store: AuthStore;
  envServiceTokens?: readonly EnvServiceTokenEntry[];
  now?: () => Date;
  freshWindowMs?: number;
}

interface RoutePolicy {
  role: AuthRole;
  scope: ServiceScope;
  globalOnly?: boolean;
  requireFreshAuth?: boolean;
  projectKey?: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractProjectKey(request: FastifyRequest): string | null {
  const params = asRecord(request.params);
  const query = asRecord(request.query);
  const body = asRecord(request.body);

  const directProject = [params?.projectKey, query?.project, query?.projectKey, body?.projectKey, body?.project]
    .find((val): val is string => typeof val === 'string' && /^[A-Z][A-Z0-9_]{0,39}$/.test(val.trim()));
  if (directProject) return directProject.trim();

  if (body?.scope === 'project' && typeof body.key === 'string' && /^[A-Z][A-Z0-9_]{0,39}$/.test(body.key.trim())) {
    return body.key.trim();
  }

  const jiraKey = [params?.jiraKey, query?.jiraKey, body?.jiraKey]
    .find((val): val is string => typeof val === 'string' && /^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$/.test(val.trim()));
  if (jiraKey) return projectKeyFromJiraKey(jiraKey.trim());

  if (typeof body?.accountId === 'string' && body.accountId.startsWith('project:')) {
    const key = body.accountId.slice('project:'.length).trim();
    if (/^[A-Z][A-Z0-9_]{0,39}$/.test(key)) return key;
  }

  return null;
}

function isPublicOrSelfManagedPath(method: string, pathname: string): boolean {
  if (
    method === 'GET'
    && (
      pathname === '/health'
      || pathname === '/health/live'
      || pathname === '/health/ready'
      || pathname === '/dashboard'
      || pathname.startsWith('/dashboard/')
    )
  ) {
    return true;
  }
  if (pathname.startsWith('/api/auth/')) {
    return true;
  }
  if (method === 'POST' && (pathname === '/webhooks/jira' || pathname === '/webhooks/slack/decisions')) {
    return true;
  }
  return false;
}

export function resolveRoutePolicy(request: FastifyRequest): RoutePolicy {
  const method = request.method.toUpperCase();
  const pathname = request.url.split('?', 1)[0];
  // These Run-scoped routes read or mutate the resource named by the path.
  // Query/body selectors must never redirect authorization to another Project.
  const stuckWorkPath = request.routeOptions?.url === '/runs/:jiraKey/:run/stuck-work'
    || request.routeOptions?.url === '/runs/:jiraKey/:run/stuck-work/notifications/:notificationId/reconcile';
  const pathJiraKey = asRecord(request.params)?.jiraKey;
  const projectKey = stuckWorkPath
    ? (typeof pathJiraKey === 'string' ? projectKeyFromJiraKey(pathJiraKey) : null)
    : extractProjectKey(request);

  if (pathname === '/api/dashboard/maintenance' || pathname.startsWith('/api/dashboard/maintenance/')) {
    const read = method === 'GET' || method === 'HEAD';
    return { role: 'admin', scope: read ? 'maintenance:read' : 'maintenance:write',
      globalOnly: true, requireFreshAuth: !read };
  }

  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    if (pathname.startsWith('/subscription-accounts')) {
      return {
        role: 'viewer',
        scope: 'api:read',
        globalOnly: true,
      };
    }
    return {
      role: 'viewer',
      scope: 'api:read',
      projectKey,
    };
  }

  if (pathname === '/kill-switch') {
    return {
      role: 'admin',
      scope: 'control:kill-switch',
      globalOnly: true,
      requireFreshAuth: true,
    };
  }

  if (pathname.startsWith('/api/emergency-controls/')) {
    const body = asRecord(request.body);
    const rawBodyProject = typeof body?.projectKey === 'string' ? body.projectKey.trim().toUpperCase() : '';
    const bodyProjectKey = /^[A-Z][A-Z0-9_]+$/.test(rawBodyProject) ? rawBodyProject : null;
    const isProjectScope = body?.scope === 'project' && bodyProjectKey !== null;
    return {
      role: 'admin',
      scope: 'control:kill-switch',
      globalOnly: !isProjectScope,
      ...(isProjectScope ? { projectKey: bodyProjectKey } : {}),
      requireFreshAuth: true,
    };
  }

  if (
    pathname === '/api/dashboard/budgets/pace-decision'
    || pathname.startsWith('/subscription-accounts')
    || pathname.startsWith('/provider-capacity')
    || pathname.startsWith('/provider-routing')
    || pathname.startsWith('/role-scorecards')
    || pathname.startsWith('/routing-proposals')
  ) {
    return {
      role: 'admin',
      scope: 'api:write',
      globalOnly: true,
      requireFreshAuth: true,
    };
  }

  if (
    request.routeOptions?.url === '/runs/:jiraKey/:run/stuck-work/notifications/:notificationId/reconcile'
    || pathname === '/scheduler/config'
    || pathname.startsWith('/agent-assignments')
    || pathname.startsWith('/shared-budgets')
    || pathname.startsWith('/reconciliation/jira/backlog/')
  ) {
    return {
      role: 'admin',
      scope: 'api:write',
      globalOnly: projectKey === null,
      projectKey,
      requireFreshAuth: true,
    };
  }

  return {
    role: 'operator',
    scope: 'api:write',
    projectKey,
  };
}

export function verifiedActor(request: FastifyRequest, fallback?: string): string {
  if (request.auth) return request.auth.actor;
  if (fallback) return fallback;
  throw new Error('Verified actor is unavailable on an unauthenticated request');
}

export function allowedProjectsForRequest(request: FastifyRequest): 'all' | Set<string> | undefined {
  return request.auth ? authorizedProjectSet(request.auth, 'viewer') : undefined;
}

export async function registerAuthGuard(app: FastifyInstance, options: AuthGuardOptions): Promise<void> {
  const now = options.now ?? (() => new Date());
  const freshWindowMs = options.freshWindowMs ?? DEFAULT_FRESH_AUTH_WINDOW_MS;

  app.addHook('preHandler', async (request, reply) => {
    const method = request.method.toUpperCase();
    const pathname = request.url.split('?', 1)[0];
    if (isPublicOrSelfManagedPath(method, pathname)) return;

    const principal = await authenticateRequest(request, options);
    if (!principal) {
      return reply.code(401).send({ message: 'Authentication required' });
    }
    request.auth = principal;

    if (!verifyCsrfForPrincipal(request, principal)) {
      return reply.code(403).send({ message: 'Session CSRF token is missing or invalid' });
    }

    const policy = resolveRoutePolicy(request);
    if (!hasScope(principal, policy.scope)) {
      return reply.code(403).send({ message: `Service credential lacks required scope: ${policy.scope}` });
    }

    let permitted = false;
    if (policy.globalOnly) {
      permitted = hasGlobalPermission(principal, policy.role);
    } else if (policy.projectKey) {
      permitted = hasProjectPermission(principal, policy.role, policy.projectKey);
    } else {
      permitted = hasAnyProjectPermission(principal, policy.role);
    }

    if (!permitted) {
      return reply.code(403).send({
        message: policy.projectKey
          ? `Insufficient permission (${policy.role} required on Project ${policy.projectKey})`
          : `Insufficient permission (${policy.role} required)`,
      });
    }

    if (policy.requireFreshAuth && principal.kind === 'user') {
      if (!isSessionFresh(principal.authenticatedAt, now().getTime(), freshWindowMs)) {
        return reply.code(403).send({
          code: 'FRESH_AUTH_REQUIRED',
          message: 'Fresh authentication is required for this critical configuration change. Sign in again to continue.',
        });
      }
    }

    // Always derive audit actor from the verified identity — never trust client-supplied actor fields.
    const body = asRecord(request.body);
    if (body && 'actor' in body) {
      body.actor = principal.actor;
    }
    const query = asRecord(request.query);
    if (query && 'actor' in query) {
      query.actor = principal.actor;
    }
  });
}
