import type { SimulatedTaskInput } from './contracts';

export function providerPermitted(task: SimulatedTaskInput | undefined, provider: string): boolean {
  const permitted = task?.project?.permittedProviders;
  if (!permitted) return true;
  const normalized = provider.trim().toLowerCase();
  return permitted.some((candidate) => candidate.trim().toLowerCase() === normalized);
}

export function anthropicProviderPermitted(task: SimulatedTaskInput | undefined): boolean {
  return providerPermitted(task, 'anthropic');
}
