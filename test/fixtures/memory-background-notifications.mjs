// Small in-memory fixture for domain monitor tests. PostgreSQL locking and
// durability are tested separately in background-work-compose.test.mjs.
let nextId = 0;
export function withMemoryNotifications(store) {
  let tail = Promise.resolve();
  const messages = [];
  store.withObservationLock = async (_key, work) => {
    const previous = tail;
    let release;
    tail = new Promise(resolve => { release = resolve; });
    await previous;
    try { return await work(store); } finally { release(); }
  };
  store.notifications = {
    messages,
    async reserve(input) {
      const found = messages.find(row => row.eventKey === input.eventKey);
      if (found) return found.notificationId;
      const notificationId = `fixture-notification-${++nextId}`;
      messages.push({ ...structuredClone(input), notificationId, state: 'pending', attempts: 0, availableAt: Date.now() });
      return notificationId;
    },
    async claim(kind, now, notificationId) {
      const message = messages.find(row => row.kind === kind && row.state === 'pending'
        && row.availableAt <= now.getTime() && (!notificationId || row.notificationId === notificationId));
      if (!message) return null;
      message.state = 'delivering';
      message.claimToken = `claim-${++message.attempts}`;
      message.claimedUntil = now.getTime() + 120_000;
      return { notificationId: message.notificationId, claimToken: message.claimToken, payload: message.payload };
    },
    async expireClaims(kind, now) {
      for (const row of messages) if (row.kind === kind && row.state === 'delivering' && row.claimedUntil <= now.getTime()) row.state = 'uncertain';
    },
    async cancelPending(kind, prefix) {
      for (const row of messages) if (row.kind === kind && row.eventKey.startsWith(prefix)) {
        row.cancelIfUnsent = true;
        if (row.state === 'pending') row.state = 'cancelled';
      }
    },
    async settle(notificationId, token, outcome, now) {
      const row = messages.find(item => item.notificationId === notificationId && item.claimToken === token);
      if (!row) return false;
      row.state = outcome === 'delivered' ? 'delivered' : outcome === 'rejected' ? (row.cancelIfUnsent ? 'cancelled' : 'pending') : 'uncertain';
      row.availableAt = now.getTime() + 30_000;
      return true;
    },
    async list(kind, scopeKey) { return messages.filter(row => row.kind === kind && row.scopeKey === scopeKey); },
    async reconcile() { throw new Error('not used in domain fixtures'); },
  };
  return store;
}
