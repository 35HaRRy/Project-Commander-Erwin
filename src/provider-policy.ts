export interface ModelPolicySource {
  confidential?: boolean | null;
  permittedProviders?: readonly string[] | null;
}

export interface ModelPolicy {
  missing: boolean;
  confidential: boolean;
  permittedProviders: string[];
}

export type ModelPolicyViolationCode = 'project-policy-missing' | 'provider-not-permitted' | 'confidential-free-model';

export interface ModelPolicyViolation {
  code: ModelPolicyViolationCode;
  detail: string;
}

export const missingModelPolicy: ModelPolicy = Object.freeze({
  missing: true,
  confidential: true,
  permittedProviders: [],
});

function normalize(provider: string): string {
  return provider.trim().toLowerCase();
}

/** Combines every known policy source into the strictest result. No provider list means no policy. */
export function combineModelPolicies(
  sources: readonly (ModelPolicySource | ModelPolicy | null | undefined)[],
): ModelPolicy {
  const known = sources.filter((source): source is ModelPolicySource | ModelPolicy => Boolean(source));
  if (known.some((source) => 'missing' in source && source.missing)) return { ...missingModelPolicy };
  const lists = known
    .map((source) => source.permittedProviders)
    .filter((list): list is readonly string[] => Array.isArray(list))
    .map((list) => new Set(list.map(normalize).filter(Boolean)));
  if (!lists.length) return { ...missingModelPolicy };
  const flags = known.map((source) => source.confidential).filter((flag): flag is boolean => typeof flag === 'boolean');
  return {
    missing: false,
    confidential: flags.length === 0 || flags.includes(true),
    permittedProviders: [...lists[0]].filter((provider) => lists.every((list) => list.has(provider))),
  };
}

export function modelPolicyViolations(
  policy: ModelPolicy,
  candidate: { provider: string; model: string; free: boolean },
): ModelPolicyViolation[] {
  if (policy.missing) {
    return [{
      code: 'project-policy-missing',
      detail: 'The Project has no model policy. Register its confidentiality and permitted providers before running model calls.',
    }];
  }
  const violations: ModelPolicyViolation[] = [];
  if (!policy.permittedProviders.includes(normalize(candidate.provider))) {
    violations.push({
      code: 'provider-not-permitted',
      detail: `Project provider allowlist does not permit '${candidate.provider}'.`,
    });
  }
  if (policy.confidential && candidate.free) {
    violations.push({
      code: 'confidential-free-model',
      detail: `Confidential projects cannot use free model '${candidate.model}'.`,
    });
  }
  return violations;
}

export function modelPolicyViolation(
  policy: ModelPolicy,
  candidate: { provider: string; model: string; free: boolean },
): ModelPolicyViolation | null {
  return modelPolicyViolations(policy, candidate)[0] ?? null;
}
