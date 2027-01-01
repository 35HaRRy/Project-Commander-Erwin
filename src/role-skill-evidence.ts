import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import type { RunIdentity, Step } from './contracts';
import type { RoleContractVersion } from './role-contract';
import { resolveRoleSkill, type SkillPhase } from './role-skills';
import { pgTaskPrReportStore, type TaskPrReportStore } from './task-pr-report-store';
import { pgTriageStore } from './triage-store';
import { hashStage1Bundle, type PinnedStage1Bundle } from './triage-rules';
import { emitTelemetry } from './telemetry';

export function pinnedSkillsVersion(pin: PinnedStage1Bundle | null): string {
  if (!pin || pin.versions.skills !== pin.bundle.versions.skills || hashStage1Bundle(pin.bundle) !== pin.bundleSha256) {
    throw new Error('Missing or inconsistent pinned Stage 1 skill bundle.');
  }
  resolveRoleSkill('plan', pin.versions.skills);
  return pin.versions.skills;
}

export function roleSkillRecorder(store: Pick<TaskPrReportStore, 'recordSkillInvocation'>, input: {
  run: RunIdentity;
  index: number;
  step: Step;
  skillsVersion: string;
  roleVersion?: RoleContractVersion;
  revision: string;
  model?: string;
  provider?: 'claude-code' | 'codex';
}) {
  const skillAndKey = (phase: SkillPhase) => {
    const skill = resolveRoleSkill(phase, input.skillsVersion, input.roleVersion);
    // A logical phase is counted once across Temporal execution/activity retries.
    // Replans with changed inputs, distinct corrections and fresh review rounds
    // have their own revisions. Persist only a digest, not Task content.
    const idempotencyKey = 'role-skill:v1:' + createHash('sha256')
      .update(JSON.stringify([input.run.jiraKey, input.run.run, input.index, input.step, skill.name, input.revision]))
      .digest('hex');
    return { skill, idempotencyKey };
  };
  return {
    skillsVersion: input.skillsVersion,
    async invoked(phase: SkillPhase) {
      const { skill, idempotencyKey } = skillAndKey(phase);
      const recorded = await store.recordSkillInvocation({
        ...input.run, idempotencyKey, stepNumber: input.index, step: input.step, role: skill.role,
        skillName: skill.name, model: input.model, provider: input.provider,
      });
      const { event } = recorded;
      if (event.jiraKey !== input.run.jiraKey || event.run !== input.run.run || event.stepNumber !== input.index
        || event.step !== input.step || event.role !== skill.role || event.skillName !== skill.name) {
        throw new Error('Conflicting skill invocation evidence.');
      }
      if (recorded.status === 'recorded') {
        emitTelemetry('lead.skill.invoked', { role: skill.role, roleVersion: input.roleVersion ?? '1.0.0',
          step: input.step, stepNumber: input.index, skillName: skill.name, outcome: 'success' }, undefined, idempotencyKey);
      }
    },
    verified(phase: SkillPhase, succeeded: boolean) {
      const { skill, idempotencyKey } = skillAndKey(phase);
      emitTelemetry('lead.skill.verified', { role: skill.role, roleVersion: input.roleVersion ?? '1.0.0',
        step: input.step, stepNumber: input.index, skillName: skill.name, outcome: succeeded ? 'success' : 'failure' },
      undefined, JSON.stringify([idempotencyKey, 'verification', succeeded]));
    },
  };
}

export async function createRunSkillRecorder(pool: Pool, input: Omit<Parameters<typeof roleSkillRecorder>[1], 'skillsVersion'>) {
  const skillsVersion = pinnedSkillsVersion(await pgTriageStore(pool).getPinnedBundle(input.run));
  return roleSkillRecorder(pgTaskPrReportStore(pool), { ...input, skillsVersion });
}
