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
import { authenticateRequest, verifyCsrfForPrincipal, isStaleCsrfForPrincipal } from './auth-api';
import type { AuthStore } from './auth-store';
import { configuredPublicOrigin, localPublicOrigin } from './public-origin';
import { auditIngress, type IngressAudit } from './webhook-delivery';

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
  publicOrigin?: string;
  requireCanonicalTransport?: boolean;
  audit?: IngressAudit;
}

interface RoutePolicy {
  role: AuthRole;
  scope: ServiceScope;
  globalOnly?: boolean;
  requireFreshAuth?: boolean;
  projectKey?: string | null;
  personalSubscription?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

const projectPattern = /^[A-Z][A-Z0-9_]{0,39}$/;
const taskPattern = /^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$/;

function validProject(value: unknown): string | null {
  return typeof value === 'string' && projectPattern.test(value) ? value : null;
}

function validTaskProject(value: unknown): string | null {
  return typeof value === 'string' && taskPattern.test(value) ? projectKeyFromJiraKey(value) : null;
}

/** Path parameters name the resource. A query or body must never choose which Project
 * authorizes access to that resource. Undefined means there is no path-bound identity;
 * null means a path identity is invalid and must fail closed. */
function pathProject(request: FastifyRequest): string | null | undefined {
  const params = asRecord(request.params);
  if (params && 'projectKey' in params) {
    const project = validProject(params.projectKey);
    if ('jiraKey' in params && validTaskProject(params.jiraKey) !== project) return null;
    return project;
  }
  if (params && 'jiraKey' in params) return validTaskProject(params.jiraKey);
  return undefined;
}

/** Every explicit resource selector must agree. A Task identifies its Project,
 * but is not permission to select a different source or destination namespace.
 * Never prefer one body/query selector while a handler consumes another. */
function inspectProjectSelectors(request: FastifyRequest): { projectKey: string | null; conflict: boolean } {
  const projects = new Set<string>();
  const tasks = new Set<string>();
  let conflict = false;
  const addProject = (value: unknown) => {
    const project = validProject(value);
    if (project) projects.add(project);
    else conflict = true;
  };
  const addTask = (value: unknown) => {
    const project = validTaskProject(value);
    if (project && typeof value === 'string') {
      projects.add(project);
      tasks.add(value);
    } else conflict = true;
  };
  const bound = pathProject(request);
  if (bound === null) conflict = true;
  if (bound) projects.add(bound);
  const pathTask = asRecord(request.params)?.jiraKey;
  if (pathTask !== undefined) addTask(pathTask);
  const query = asRecord(request.query);
  const body = asRecord(request.body);
  for (const selector of [query, body]) {
    if (!selector) continue;
    if (selector.projectKey != null) addProject(selector.projectKey);
    // A body may carry a Project policy object, not an identity.
    if (selector.project != null
      && (selector === query || typeof selector.project !== 'object' || Array.isArray(selector.project))) {
      addProject(selector.project);
    }
    if (selector.jiraKey != null) addTask(selector.jiraKey);
    if (selector.triggeredByJiraKey != null) addTask(selector.triggeredByJiraKey);
    if (bound && (selector.scope === 'global' || selector.scopeType === 'global')) conflict = true;
    if (selector.scope === 'project' && selector.key !== undefined) addProject(selector.key);
    if (typeof selector.accountId === 'string' && selector.accountId.startsWith('project:')) {
      addProject(selector.accountId.slice('project:'.length));
    }
  }
  return { projectKey: projects.values().next().value ?? null, conflict: conflict || projects.size > 1 || tasks.size > 1 };
}

function extractProjectKey(request: FastifyRequest): string | null {
  return inspectProjectSelectors(request).projectKey;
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
  const projectKey = extractProjectKey(request);
  const body = asRecord(request.body);
  const query = asRecord(request.query);
  const read = ['GET', 'HEAD', 'OPTIONS'].includes(method);
  const explicitGlobalWrite = !read && (body?.scope === 'global' || body?.scopeType === 'global');
  // Internal memory collections and opaque IDs have no Project identity in the
  // path. Only grant scoped access where the handler actually consumes a filter.
  if (pathname.startsWith('/memory/') && !pathname.startsWith('/memory/effective/')) {
    const scopedFilter = read
      ? ((pathname === '/memory/proposals' && validTaskProject(query?.jiraKey))
        || (['/memory/proposals', '/memory/entries', '/memory/consolidation/prs', '/memory/consolidation/conflicts'].includes(pathname) && validProject(query?.projectKey)))
      : (pathname === '/memory/proposals/invalidation' && validTaskProject(body?.jiraKey))
        || (pathname === '/memory/consolidation/run' && body?.scope === 'project' && validProject(body?.projectKey));
    return { role: read ? 'viewer' : 'operator', scope: read ? 'api:read' : 'api:write',
      globalOnly: explicitGlobalWrite || !scopedFilter, projectKey };
  }
  if (method === 'POST' && (pathname === '/agent-assignment-changes' || pathname === '/agent-assignments/preview')) {
    // These operations choose their scope from the body (including explicit global
    // scope), never from a matching Project in an unrelated query string.
    const body = asRecord(request.body);
    const project = body?.scopeType === 'global' ? null : validProject(body?.projectKey);
    return { role: 'admin', scope: 'api:write', globalOnly: project === null, projectKey: project, requireFreshAuth: true };
  }

  if (pathname === '/api/dashboard/apps-defaults' || pathname === '/api/dashboard/apps-defaults/preview'
    || pathname.startsWith('/api/dashboard/apps-defaults/projects/')) {
    // Path identity only; query/body selectors cannot grant global access.
    const project = pathProject(request) ?? null;
    return { role: read ? 'viewer' : 'admin', scope: read ? 'api:read' : 'api:write',
      globalOnly: project === null, projectKey: project, requireFreshAuth: !read };
  }
  if (pathname.startsWith('/api/dashboard/test-lab/lifecycle/projects/')) {
    const project = pathProject(request) ?? null;
    return { role: read ? 'viewer' : 'operator', scope: read ? 'api:read' : 'api:write',
      globalOnly: project === null, projectKey: project, requireFreshAuth: !read };
  }
  if(pathname==='/api/dashboard/provider-fallback-settings')return {role:'admin',scope:read?'api:read':'api:write',globalOnly:true,requireFreshAuth:!read};
  // These Task-scoped paid routes are not global provider administration.
  // Scope comes exclusively from the exact Jira key, never an unrelated
  // project field supplied alongside it; handler additionally requires a human.
  if (pathname === '/provider-capacity/task-paid-estimate' || pathname === '/provider-capacity/task-paid-consents') {
    const input=asRecord(pathname.endsWith('/task-paid-estimate') ? request.query : request.body);
    const jiraKey=typeof input?.jiraKey==='string' && /^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$/.test(input.jiraKey) ? input.jiraKey : null;
    const taskProject=jiraKey ? projectKeyFromJiraKey(jiraKey) : null;
    const write=pathname.endsWith('/task-paid-consents');
    return {role:'admin',scope:write?'api:write':'api:read',projectKey:taskProject,globalOnly:taskProject===null,...(write?{requireFreshAuth:true}:{})};
  }

  if(pathname==='/agent-assignment-decision-table'||pathname==='/agent-assignments/effective'){
    const project=validProject(query?.projectKey);
    return {role:'viewer',scope:'api:read',globalOnly:!project,projectKey:project||null};
  }
  if(pathname.startsWith('/subscription-accounts')) {
    const route=request.routeOptions?.url;
    const personalRead=(method==='GET'||method==='HEAD') && (route==='/subscription-accounts'||route==='/subscription-accounts/:accountId/consumption');
    const personalWrite=(method==='POST' && [
      '/subscription-accounts','/subscription-accounts/:accountId/test','/subscription-accounts/:accountId/sign-in',
      '/subscription-accounts/:accountId/sign-out','/subscription-accounts/:accountId/disconnect','/subscription-accounts/:accountId/grant',
    ].includes(route??'')) || (method==='DELETE' && route==='/subscription-accounts/:accountId');
    // Only these personal templates use verified human ownership independently of membership.
    // Account handlers still verify the exact owner; new aliases independently require current membership.
    if(personalRead||personalWrite)return {role:'viewer',scope:personalRead?'api:read':'api:write',personalSubscription:true,requireFreshAuth:personalWrite};
    if(((method==='GET'||method==='HEAD')&&route==='/subscription-accounts/projects/:projectKey/status') || (method==='POST'&&route==='/subscription-accounts/projects/:projectKey/priority')){
      const project=pathProject(request)??null;
      return {role:'admin',scope:read?'api:read':'api:write',projectKey:project,globalOnly:project===null,requireFreshAuth:!read};
    }
    // Unknown/future subscription routes never inherit the personal exception.
    return {role:'admin',scope:read?'api:read':'api:write',globalOnly:true,requireFreshAuth:!read};
  }
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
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
  const publicOrigin = configuredPublicOrigin(options.publicOrigin ?? localPublicOrigin);
  const auditDenied = (request: FastifyRequest, durationMs: number) => {
    const params = asRecord(request.params);
    const jiraKey = typeof params?.jiraKey === 'string' ? params.jiraKey : undefined;
    const run = typeof params?.run === 'string' && /^[1-9][0-9]{0,9}$/.test(params.run) ? Number(params.run) : undefined;
    auditIngress(options.audit, { endpoint: ['GET', 'HEAD', 'OPTIONS'].includes(request.method) ? 'read' : 'write', outcome: 'unauthorized', jiraKey, run, durationMs });
  };

  app.addHook('preHandler', async (request, reply) => {
    const method = request.method.toUpperCase();
    const pathname = request.url.split('?', 1)[0];
    if (isPublicOrSelfManagedPath(method, pathname)) return;

    reply.header('cache-control', 'no-store');
    if (pathProject(request) === null) return reply.code(400).send({ message: 'Invalid path resource identity' });
    const principal = await authenticateRequest(request, options);
    if (!principal) {
      auditDenied(request, reply.elapsedTime);
      return reply.code(401).send({ message: 'Authentication required' });
    }
    request.auth = principal;

    // Only the decision endpoint can offer the explicit pre-write retry outcome.
    // Genuine scope/role/fresh-auth denials must take precedence over that outcome.
    const validCsrf = verifyCsrfForPrincipal(request, principal, publicOrigin, options.requireCanonicalTransport);
    const staleDecisionCsrf = !validCsrf && method === 'POST' && pathname === '/api/dashboard/decisions'
      && isStaleCsrfForPrincipal(request, principal, publicOrigin, options.requireCanonicalTransport);
    if (!validCsrf && !staleDecisionCsrf) {
      auditDenied(request, reply.elapsedTime);
      return reply.code(403).send({ message: 'Browser origin, transport or session CSRF token is missing or invalid' });
    }

    if (inspectProjectSelectors(request).conflict) {
      auditDenied(request, reply.elapsedTime);
      return reply.code(403).send({ message: 'Project or Task selectors conflict' });
    }
    const policy = resolveRoutePolicy(request);
    if (!hasScope(principal, policy.scope)) {
      return reply.code(403).send({ message: `Service credential lacks required scope: ${policy.scope}` });
    }

    let permitted = false;
    const body = asRecord(request.body);
    const explicitGlobalWrite = !['GET', 'HEAD', 'OPTIONS'].includes(method)
      && (body?.scope === 'global' || body?.scopeType === 'global');
    if(policy.personalSubscription){
      permitted=principal.kind==='user'&&!explicitGlobalWrite&&extractProjectKey(request)===null;
    }else if (policy.globalOnly || explicitGlobalWrite) {
      permitted = hasGlobalPermission(principal, policy.role);
    } else if (policy.projectKey) {
      permitted = hasProjectPermission(principal, policy.role, policy.projectKey);
    } else {
      permitted = hasAnyProjectPermission(principal, policy.role);
    }

    if (!permitted) {
      auditDenied(request, reply.elapsedTime);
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

    if (staleDecisionCsrf) {
      auditDenied(request, reply.elapsedTime);
      return reply.code(403).send({ code: 'STALE_CSRF', message: 'Session CSRF token is stale; refresh the current session' });
    }
    // Always derive audit actor from the verified identity — never trust client-supplied actor fields.
    if (body && 'actor' in body) {
      body.actor = principal.actor;
    }
    const query = asRecord(request.query);
    if (query && 'actor' in query) {
      query.actor = principal.actor;
    }
  });
}
