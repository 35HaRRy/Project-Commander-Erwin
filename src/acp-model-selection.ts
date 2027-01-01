import type { AcpClient } from './acp-client.js';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function configEntries(value: unknown): Record<string, unknown>[] {
  return isObject(value) && Array.isArray(value.configOptions)
    ? value.configOptions.filter(isObject)
    : [];
}

function exactSelection(entries: readonly Record<string, unknown>[], configId: string, model: string): boolean {
  return entries.some((entry) => entry.id === configId
    && typeof entry.currentValue === 'string'
    && entry.currentValue.toLowerCase() === model.toLowerCase());
}

function modelMentionedIn(text: string, model: string): boolean {
  const escaped = model.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i').test(text);
}

function confirmedSelection(
  entries: readonly Record<string, unknown>[],
  configId: string,
  model: string,
  exact: boolean,
): boolean {
  return entries.some((entry) => entry.id === configId
    && typeof entry.currentValue === 'string'
    && (entry.currentValue.toLowerCase() === model.toLowerCase()
      || (!exact && modelMentionedIn(entry.currentValue, model))));
}

export function advertisedAcpFamilyModel(created: unknown, family: string, configId = 'model'): string | undefined {
  const entry = configEntries(created).find(item => item.id === configId);
  if (!entry) return undefined;
  if (typeof entry.currentValue === 'string' && modelMentionedIn(entry.currentValue, family)) return entry.currentValue;
  const options = Array.isArray(entry.options) ? entry.options.filter(isObject) : [];
  const candidate = options.find(option => typeof option.value === 'string' && option.value.toLowerCase() === family.toLowerCase())
    ?? options.find(option => typeof option.value === 'string' && [option.value, option.name].some(value => typeof value === 'string' && modelMentionedIn(value, family)));
  return typeof candidate?.value === 'string' ? candidate.value : undefined;
}

export async function ensureAcpModelSelection(
  client: AcpClient,
  created: unknown,
  options: {
    sessionId: string;
    model?: string;
    modelConfigId?: string;
    modelSelectionMode?: 'exact' | 'family';
    role: 'planner' | 'implementer' | 'reviewer' | 'test-writer';
    timeoutMs?: number;
  },
): Promise<void> {
  if (!options.model) return;
  const modelConfigId = options.modelConfigId ?? 'model';
  if (exactSelection(configEntries(created), modelConfigId, options.model)) return;
  let updated: unknown;
  try {
    updated = await client.request('session/set_config_option', {
      sessionId: options.sessionId,
      configId: modelConfigId,
      value: options.model,
    }, options.timeoutMs ?? 60_000);
  } catch {
    throw new Error('The agent rejected ACP model selection; cause unverified. Operator review required; no automatic fallback.');
  }
  const entries = configEntries(updated);
  if (!confirmedSelection(
    entries.length ? entries : configEntries(created),
    modelConfigId,
    options.model,
    options.modelSelectionMode !== 'family',
  )) {
    throw new Error('The agent did not confirm pinned model selection; cause unverified. Operator review required; no automatic fallback.');
  }
}
