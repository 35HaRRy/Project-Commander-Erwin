import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isAbsolute, matchesGlob, relative, resolve, sep } from 'node:path';
import { roleAllowsAction, RoleContractError, type AgentRole, type RoleContract, type RoleToolAction } from './role-contract';

export type ToolPermissionEffect = 'deny' | 'ask' | 'allow';
export interface ToolPermissionRule {
  action: RoleToolAction;
  target: string;
  effect: ToolPermissionEffect;
  role?: AgentRole;
  projectKey?: string;
}
export interface ToolPermissionRequest {
  role: AgentRole;
  action: 'Read' | 'Write';
  target: string;
  revision: string;
  isActive: () => boolean;
}
export interface ToolPermissionPolicy {
  rules: readonly ToolPermissionRule[];
  projectKey?: string;
  ask?: (request: ToolPermissionRequest) => Promise<boolean>;
}
const actions = ['Read', 'Write', 'Exec', 'Fetch'];
const roles = ['planner', 'implementer', 'reviewer', 'test-writer'];
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Only host configuration supplies rules; no Task or adapter metadata is policy. */
export function parseToolPermissionRules(raw: unknown): readonly ToolPermissionRule[] {
  if (!Array.isArray(raw) || raw.length > 500) throw new RoleContractError('tool-denied');
  return raw.map((rule): ToolPermissionRule => {
    if (!object(rule) || Object.keys(rule).some(key => !['action', 'target', 'effect', 'role', 'projectKey'].includes(key))
      || typeof rule.action !== 'string' || !actions.includes(rule.action) || typeof rule.effect !== 'string' || !['deny', 'ask', 'allow'].includes(rule.effect)
      || typeof rule.target !== 'string' || !rule.target.trim() || rule.target.length > 500
      || /[\u0000-\u001f\u007f\\]/.test(rule.target)
      || (rule.role !== undefined && (typeof rule.role !== 'string' || !roles.includes(rule.role)))
      || (rule.projectKey !== undefined && (typeof rule.projectKey !== 'string' || !/^[A-Z][A-Z0-9_]{0,79}$/.test(rule.projectKey)))) {
      throw new RoleContractError('tool-denied');
    }
    return Object.freeze({ action: rule.action, target: rule.target, effect: rule.effect, role: rule.role, projectKey: rule.projectKey } as ToolPermissionRule);
  });
}

export function readToolPermissionRules(raw = process.env.PC_ERWIN_TOOL_PERMISSION_RULES): readonly ToolPermissionRule[] {
  if (!raw) return [];
  try { return parseToolPermissionRules(JSON.parse(raw)); }
  catch { throw new RoleContractError('tool-denied'); }
}

/** Unknown and out-of-role actions deny before rule matching. A Project allow
 * cannot override any global or Project deny or ask. No rule widens the role. */
export function resolveToolPermission(role: RoleContract, action: unknown, target: string, rules: readonly ToolPermissionRule[],
  { projectKey, inScope, protectedOperation }: { projectKey?: string; inScope: boolean; protectedOperation: boolean }): ToolPermissionEffect {
  if (!roleAllowsAction(role, action) || !inScope || protectedOperation) return 'deny';
  const effects = new Set(rules.filter(rule => rule.action === action && (!rule.role || rule.role === role.role)
    && (!rule.projectKey || rule.projectKey === projectKey) && matchesGlob(target, rule.target)).map(rule => rule.effect));
  return effects.has('deny') ? 'deny' : effects.has('ask') ? 'ask' : 'allow';
}

/** Existing per-role write validators remain authoritative after approval. */
function protectedPath(target: string) {
  return target.split('/').some(part => /^\.(?:git|env(?:\..*)?|ssh|aws|claude|codex|gnupg)$/i.test(part)
    || /^(?:id_(?:rsa|ed25519|ecdsa)(?:\.pub)?|credentials(?:\.json)?|.*\.(?:pem|key|p12|pfx))$/i.test(part));
}
export async function authorizeMediatedTool(input: {
  policy: ToolPermissionPolicy; role: RoleContract; method: 'fs/read_text_file' | 'fs/write_text_file'; cwd: string;
  sessionId: string; requestId: string | number; params: unknown; isActive: () => boolean;
  writeInScope?: (relativePath: string) => boolean;
  authorize?: () => Promise<void>;
}): Promise<void> {
  const { policy, role, method, params, isActive } = input;
  const action = method === 'fs/read_text_file' ? 'Read' : 'Write';
  const rules = parseToolPermissionRules(policy.rules);
  const deny = (): never => { throw new RoleContractError('tool-denied'); };
  if (!isActive() || !object(params) || params.sessionId !== input.sessionId || typeof params.path !== 'string' || !isAbsolute(params.path)) deny();
  const root = await realpath(input.cwd);
  const targetPath = resolve((params as {path: string}).path);
  const relativePath = relative(root, targetPath).split(sep).join('/');
  if (!relativePath || relativePath === '..' || relativePath.startsWith('../') || isAbsolute(relativePath) || protectedPath(relativePath)) deny();
  const resolvedTarget = action === 'Read' ? await realpath(targetPath).catch(() => targetPath) : targetPath;
  const canonical = relative(root, resolvedTarget).split(sep).join('/');
  if (!canonical || canonical === '..' || canonical.startsWith('../') || isAbsolute(canonical) || protectedPath(canonical)) deny();
  let inScope = action === 'Read';
  if (action === 'Write') {
    try { inScope = input.writeInScope?.(relativePath) === true; } catch { inScope = false; }
  }
  const decision = resolveToolPermission(role, action, canonical, rules, { projectKey: policy.projectKey, inScope, protectedOperation: false });
  const lexicalDecision = resolveToolPermission(role, action, relativePath, rules, { projectKey: policy.projectKey, inScope, protectedOperation: false });
  if (decision === 'deny' || lexicalDecision === 'deny') deny();
  if (decision === 'ask' || lexicalDecision === 'ask') {
    // A fresh nonce prevents a later RPC, prompt, process or activity retry from
    // inheriting old consent, even when the adapter reuses an id or arguments.
    const revision = createHash('sha256').update(JSON.stringify([randomUUID(), input.sessionId, input.requestId, role.role, method, params])).digest('hex');
    if (!policy.ask || !await policy.ask({ role: role.role, action, target: canonical, revision, isActive })) deny();
    // Recheck the current host authorization and the real read target after a
    // human wait. A changed target cannot inherit the original approval.
    await input.authorize?.();
    if (action === 'Read' && await realpath(targetPath).catch(() => targetPath) !== resolvedTarget) deny();
  }
  if (!isActive()) deny();
}

/** ACP native tool permission requests are unmediated: adapter-supplied kind,
 * title, path and options are not proof of an executable scoped operation.
 * Never select allow or a persistent choice; malformed/duplicate choices cancel. */
export function rejectNativePermission(params: unknown) {
  if (!object(params) || !Array.isArray(params.options) || params.options.length > 50) return { outcome: 'cancelled' };
  const choices = params.options;
  if (choices.some(choice => !object(choice) || typeof choice.optionId !== 'string' || !choice.optionId || choice.optionId.length > 200)
    || new Set(choices.map(choice => choice.optionId)).size !== choices.length) return { outcome: 'cancelled' };
  const reject = choices.find(choice => choice.kind === 'reject_once');
  return reject ? { outcome: 'selected', optionId: reject.optionId } : { outcome: 'cancelled' };
}
