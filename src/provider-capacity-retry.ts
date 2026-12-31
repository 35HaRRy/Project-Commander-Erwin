/** Only a host admission denial with known reset and proof no model call was dispatched
 * may trigger an automatic first-prompt step retry. Every retry re-enters Lead admission,
 * acquires a new budget attempt and rechecks Project policy, WIP and manual step holds.
 * Partial steps, safety/policy refusals and unknown/pace/paid waits stay in human recovery. */
export function providerCapacityRetryDelay(error: unknown, now: number, step: string): number | null {
  if (!['plan','implement'].includes(step)) return null;
  let cause: unknown = error;
  for (let depth=0; depth<5 && cause && typeof cause==='object'; depth++) {
    const candidate = cause as {type?:unknown;details?:unknown;cause?:unknown};
    if (candidate.type === 'ProviderCapacityHeld') {
      const detail=Array.isArray(candidate.details) ? candidate.details[0] as {reason?:unknown;retryAfter?:unknown;firstPrompt?:unknown} : undefined;
      if (!detail || detail.firstPrompt!==true || !['five-hour-window-full','provider-limit-error','interactive-reserve-reached'].includes(String(detail.reason)) || typeof detail.retryAfter!=='string') return null;
      const delay = Date.parse(detail.retryAfter)-now;
      if (!Number.isFinite(delay) || delay>7*24*60*60_000) return null;
      return Math.max(60_000, delay);
    }
    cause=candidate.cause;
  }
  return null;
}
