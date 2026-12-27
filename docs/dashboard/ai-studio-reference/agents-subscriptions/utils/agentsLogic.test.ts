import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GLOBAL_DEFAULT_ASSIGNMENTS,
  INITIAL_PILOT_ASSIGNMENTS,
  INITIAL_PILOT_POLICY,
  INITIAL_SUBSCRIPTION_ACCOUNTS,
} from '../data/agentsData';
import { validateRoleAssignments } from './agentsLogic';

test('validateRoleAssignments passes initial valid pilot assignments', () => {
  const res = validateRoleAssignments(
    INITIAL_PILOT_ASSIGNMENTS,
    INITIAL_SUBSCRIPTION_ACCOUNTS as any,
    INITIAL_PILOT_POLICY as any
  );
  assert.equal(res.isValid, true);
});

test('validateRoleAssignments catches reviewer independence failure when reviewer shares implementer provider', () => {
  const badAssignments = {
    ...INITIAL_PILOT_ASSIGNMENTS,
    Reviewer: {
      role: 'Reviewer' as const,
      agent: 'claude-code' as const,
      model: 'Haiku',
      provider: 'claude-code' as const,
      accountAlias: 'claude-primary@example.test',
      source: 'project' as const,
    },
  };
  const res = validateRoleAssignments(badAssignments, INITIAL_SUBSCRIPTION_ACCOUNTS as any, INITIAL_PILOT_POLICY as any);
  assert.equal(res.isValid, false);
  assert.equal(res.errorCode, 'reviewer-provider-not-independent');
});

test('validateRoleAssignments catches unevaluated model failure', () => {
  const policyWithOpencode = {
    ...INITIAL_PILOT_POLICY,
    permittedProviders: ['claude-code' as const, 'codex' as const, 'opencode' as any],
  };
  const badAssignments = {
    ...GLOBAL_DEFAULT_ASSIGNMENTS,
    Planner: {
      role: 'Planner' as const,
      agent: 'codex' as const,
      model: 'DeepSeek V4.1 Flash Free',
      provider: 'opencode' as any,
      accountAlias: 'codex-reviewer@example.test',
      source: 'project' as const,
    },
  };
  const res = validateRoleAssignments(badAssignments, INITIAL_SUBSCRIPTION_ACCOUNTS as any, policyWithOpencode as any);
  assert.equal(res.isValid, false);
  assert.equal(res.errorCode, 'model-not-evaluated');
});

test('validateRoleAssignments catches confidential free model blocking', () => {
  const confidentialPolicy = {
    ...INITIAL_PILOT_POLICY,
    confidentialBlocked: true,
    permittedProviders: ['claude-code' as const, 'codex' as const, 'opencode' as any],
  };
  const badAssignments = {
    ...GLOBAL_DEFAULT_ASSIGNMENTS,
    Planner: {
      role: 'Planner' as const,
      agent: 'codex' as const,
      model: 'DeepSeek V4.1 Flash Free',
      provider: 'opencode' as any,
      accountAlias: 'codex-reviewer@example.test',
      source: 'project' as const,
    },
  };
  const res = validateRoleAssignments(badAssignments, INITIAL_SUBSCRIPTION_ACCOUNTS as any, confidentialPolicy as any);
  assert.equal(res.isValid, false);
});
