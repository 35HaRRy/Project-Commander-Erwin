import { hasProjectPermission, type UserPrincipal } from './auth';
import type { AuthStore } from './auth-store';

/** Shared channel-side permission check. Call on each signed interaction, including a modal submission. */
export function authorizeLinkedSlackOperator(store: Pick<AuthStore, 'findUserBySlack'>) {
  return async ({teamId, slackUserId, projectKey}: {
    teamId: string; slackUserId: string; projectKey: string;
  }): Promise<{ actor: string } | null> => {
    const user = await store.findUserBySlack(teamId, slackUserId);
    if (!user || user.status !== 'active') return null;
    const principal: UserPrincipal = {
      kind: 'user', userId: user.userId, email: user.email, displayName: user.displayName,
      actor: user.email, globalRole: user.globalRole, projectRoles: user.projectRoles,
      sessionId: 'slack-decision', authenticatedAt: new Date().toISOString(),
    };
    return hasProjectPermission(principal, 'operator', projectKey) ? {actor: user.email} : null;
  };
}
