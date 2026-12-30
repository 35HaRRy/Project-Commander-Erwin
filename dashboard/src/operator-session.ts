import { createContext, useContext } from 'react';
import type { DashboardAuthSession } from './auth-api';

export const VerifiedSessionContext = createContext<DashboardAuthSession | null>(null);
export const useVerifiedSession = () => useContext(VerifiedSessionContext);
export const useVerifiedActor = () => useVerifiedSession()?.user.email ?? null;

// This is presentation only: the backend remains responsible for authorizing
// every read/action. Scoped roles originate in the verified session response.
export function projectChoices(session: DashboardAuthSession | null, serverProjects: readonly string[]): string[] {
  return [...new Set(session && !session.user.globalRole ? Object.keys(session.user.projectRoles) : serverProjects)].sort();
}

export function projectFilterForSession(session: DashboardAuthSession | null, requested: string): string {
  return session && !session.user.globalRole && requested && !Object.hasOwn(session.user.projectRoles, requested) ? '' : requested;
}
