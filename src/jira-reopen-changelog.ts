export interface RecoveredReopenEvidence {
  eventId: string;
  actor: string;
  fromStatus: string;
  toStatus: string;
  occurredAt: string;
}

const terminal = new Set(['done', 'failed', 'cancelled', 'canceled']);
const reopenTargets = new Set(['waiting', 'ready', 'in progress', 'reopened', 'open', 'to do']);

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

/** Jira Cloud changelog pages are oldest first. Never guess from a partial or changing history.
 * https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-issueidorkey-changelog-get
 */
export async function findVerifiedReopen(
  fetchPage: (startAt: number) => Promise<unknown>,
  closeTime: Date,
  expectedStatus: string,
  liveStatus: string,
): Promise<RecoveredReopenEvidence | null> {
  let startAt = 0;
  let total: number | null = null;
  let lastTime = -Infinity;
  const ids = new Set<string>();
  const changes: RecoveredReopenEvidence[] = [];
  const close = closeTime.getTime();
  if (!Number.isFinite(close)) return null;

  for (let pageIndex = 0; pageIndex < 20; pageIndex++) {
    const page = record(await fetchPage(startAt));
    if (!page || page.startAt !== startAt || typeof page.total !== 'number'
        || !Number.isSafeInteger(page.total) || page.total < 0
        || (total !== null && total !== page.total)
        || typeof page.isLast !== 'boolean' || !Array.isArray(page.values)) return null;
    total = page.total;
    if (startAt + page.values.length > total || (!page.isLast && page.values.length === 0)) return null;
    for (const entry of page.values) {
      const value = record(entry);
      if (!value || typeof value.id !== 'string' || !/^\d{1,128}$/.test(value.id)
          || ids.has(value.id) || typeof value.created !== 'string' || !Array.isArray(value.items)) return null;
      const time = Date.parse(value.created);
      if (!Number.isFinite(time) || time < lastTime) return null;
      lastTime = time;
      ids.add(value.id);
      const statuses = value.items.map(record).filter(item => item?.field === 'status' || item?.fieldId === 'status');
      if (statuses.length > 1 || value.items.some(item => !record(item))) return null;
      const status = statuses[0];
      if (!status || time <= close) continue;
      const author = record(value.author);
      const target: unknown = status['toString'];
      if (typeof status.fromString !== 'string' || typeof target !== 'string'
          || typeof author?.accountId !== 'string' || !author.accountId.trim()
          || author.accountId.length > 200) return null;
      changes.push({ eventId: value.id, actor: author.accountId,
        fromStatus: status.fromString.trim(), toStatus: target.trim(),
        occurredAt: new Date(time).toISOString() });
    }
    startAt += page.values.length;
    if (page.isLast) {
      if (startAt !== total) return null;
      // Only one unambiguous, continuous, post-close reopen cycle; never infer an earlier Run.
      const normalize = (s: string) => s.toLowerCase();
      let current = normalize(expectedStatus);
      if (!terminal.has(current)) return null;
      let reopen: RecoveredReopenEvidence | null = null;
      for (const change of changes) {
        const from = normalize(change.fromStatus), to = normalize(change.toStatus);
        if (from !== current) return null;
        if (terminal.has(from) && reopenTargets.has(to)) {
          if (reopen) return null;
          reopen = change;
        } else if (terminal.has(to) || !reopen) {
          // A post-close terminal publication may precede the reopen, but is ambiguous if
          // the close evidence and the changelog do not agree on the prior status.
          return null;
        }
        current = to;
      }
      return current === normalize(liveStatus) ? reopen : null;
    }
    if (startAt >= total) return null;
  }
  return null;
}
