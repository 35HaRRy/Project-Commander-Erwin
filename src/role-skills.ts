import { getRoleContract, type RoleContractVersion } from './role-contract';

export type SkillPhase = 'plan' | 'red' | 'green' | 'review';
export const baselineSkillsVersion = 'stage1-skills@1.0.0' as const;

const v1 = Object.freeze({
  plan: Object.freeze({ role: 'planner', name: 'planner-clarity@1.0.0', instructions: Object.freeze([
    'First assess whether the supplied clarity resolution covers the gaps. Record unresolved assumptions and the scope in the specification; do not invent approval or skip a human gate.',
    'Express each acceptance criterion as an observable result; specify how each will be verified and which intended files and independent subtasks are needed.',
  ]) }),
  red: Object.freeze({ role: 'implementer', name: 'implementer-red@1.0.0', instructions: Object.freeze([
    'Select tests against the plan acceptance criteria. Write tests before production changes; the Lead must independently observe a real failing test before the next phase.',
  ]) }),
  green: Object.freeze({ role: 'implementer', name: 'implementer-green@1.0.0', instructions: Object.freeze([
    'Make the smallest scoped change for the acceptance criteria. Keep the red tests and report verification requirements; the Lead independently runs tests and only records a passing checkpoint with evidence.',
  ]) }),
  review: Object.freeze({ role: 'reviewer', name: 'review-acceptance@1.0.0', instructions: Object.freeze([
    'For each acceptance criterion, compare the actual reviewed change and verification evidence. Report blocking findings when required behavior or verification is missing; a prior review is not fresh evidence.',
  ]) }),
} as const);

/** Immutable code-owned release. New skills require a new bundle version; no
 * project file, model output or mutable memory supplies executable instructions. */
export function resolveRoleSkill(phase: SkillPhase, version: unknown = baselineSkillsVersion, roleVersion?: RoleContractVersion) {
  if (version !== baselineSkillsVersion || !Object.hasOwn(v1, phase)) throw new Error('Unsupported pinned skill version or phase.');
  const skill = v1[phase];
  getRoleContract(skill.role, roleVersion);
  return skill;
}

export function roleSkillInstructions(phase: SkillPhase, version?: string): string[] {
  const skill = resolveRoleSkill(phase, version);
  return [`Lead-approved reusable skill: ${skill.name}.`, ...skill.instructions];
}

export function isHostRoleSkillName(name: string): boolean {
  return Object.values(v1).some(skill => skill.name === name);
}
