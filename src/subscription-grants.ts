export type SubscriptionGrantMode = 'selected-projects' | 'all-my-projects' | 'no-project-access';
export interface SubscriptionGrant { ownerUserId: string | null; mode: SubscriptionGrantMode; projectKeys: string[] }
interface GrantOwner { userId: string; active: boolean; globalRole: string | null; projectKeys: string[] }
const projectPattern = /^[A-Z][A-Z0-9_]{0,39}$/;
export function normalizeSubscriptionGrant(mode: unknown, projectKeys: unknown): {mode: SubscriptionGrantMode;projectKeys:string[]} {
  if (mode !== 'selected-projects' && mode !== 'all-my-projects' && mode !== 'no-project-access') throw new Error('Invalid Project access mode');
  if (!Array.isArray(projectKeys) || !projectKeys.every(k => typeof k === 'string' && projectPattern.test(k)) || projectKeys.length > 1000 || (mode !== 'selected-projects' && projectKeys.length)) throw new Error('Invalid selected Projects');
  return {mode, projectKeys: [...new Set<string>(projectKeys)].sort()};
}
export function subscriptionGrantPermits(grant: SubscriptionGrant | null, owner: GrantOwner | null, projectKey: string): boolean {
  if (!grant?.ownerUserId || !owner?.active || owner.userId !== grant.ownerUserId || !projectPattern.test(projectKey)) return false;
  if (!(owner.globalRole || owner.projectKeys.includes(projectKey))) return false;
  return grant.mode === 'all-my-projects' || (grant.mode === 'selected-projects' && grant.projectKeys.includes(projectKey));
}
