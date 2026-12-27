import type {
  ProjectPolicy,
  RoleAssignment,
  SubscriptionAccount,
  ValidationResult,
} from '../types/agents';
import { MODEL_CATALOG } from '../data/agentsData';

export function validateRoleAssignments(
  assignments: Record<string, RoleAssignment>,
  accounts: SubscriptionAccount[],
  policy: ProjectPolicy
): ValidationResult {
  const availableAccounts = accounts.filter((a) => a.state === 'available');

  for (const roleName of ['Planner', 'Implementer', 'Reviewer']) {
    const a = assignments[roleName];
    if (!a) {
      return { isValid: false, errorCode: 'account-missing', message: `Missing role assignment for ${roleName}` };
    }

    // 1. Check account connected & available
    const matchedAcc = availableAccounts.find((acc) => acc.alias === a.accountAlias);
    if (!matchedAcc) {
      return {
        isValid: false,
        errorCode: 'account-missing',
        message: `Account "${a.accountAlias}" for ${roleName} is not connected or available.`,
      };
    }

    // 2. Check permitted provider
    if (!policy.permittedProviders.includes(a.provider as any)) {
      return {
        isValid: false,
        errorCode: 'provider-not-permitted',
        message: `Provider "${a.provider}" for ${roleName} is not permitted by project policy (${policy.key}).`,
      };
    }

    // 3. Check model evaluation & free model restriction
    const modelMeta = MODEL_CATALOG.find((m) => m.id === a.model);
    if (!modelMeta) {
      return {
        isValid: false,
        errorCode: 'model-not-evaluated',
        message: `Model "${a.model}" is not recognized in the model catalog.`,
      };
    }

    if (!modelMeta.evaluated) {
      return {
        isValid: false,
        errorCode: 'model-not-evaluated',
        message: `Model "${a.model}" for ${roleName} has not been evaluated for automated delivery control planes.`,
      };
    }

    if (policy.confidentialBlocked && modelMeta.free) {
      return {
        isValid: false,
        errorCode: 'confidential-free-model-blocked',
        message: `Free model "${a.model}" for ${roleName} is blocked by confidential project policy.`,
      };
    }
  }

  // 4. Reviewer independence check
  const implementerProvider =
    policy.fallbackProviderCheck !== 'use-effective'
      ? policy.fallbackProviderCheck
      : assignments['Implementer']?.provider;

  const reviewerProvider = assignments['Reviewer']?.provider;

  if (implementerProvider && reviewerProvider && implementerProvider === reviewerProvider) {
    return {
      isValid: false,
      errorCode: 'reviewer-provider-not-independent',
      message: `Reviewer provider ("${reviewerProvider}") must be independent from Implementer provider ("${implementerProvider}"). Two accounts at the same provider cannot satisfy independence.`,
    };
  }

  return { isValid: true };
}

export function formatTimingNotice(actionType: 'disconnect' | 'routing-pr'): string {
  if (actionType === 'disconnect') {
    return 'Disconnecting an account removes PC Erwin access immediately. Active Runs keep their pinned reference and fail closed instead of falling back.';
  }
  return 'Role assignment changes take effect only after a human-approved routing PR is activated, and apply exclusively to newly started Runs. Active Runs keep the assignments pinned when they started.';
}
