import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findVerifiedReopen } from '../dist/jira-reopen-changelog.js';

const close = new Date('2026-12-21T00:00:00Z');
const entry = (id, from, to, date = '2026-12-21T00:01:00Z') => ({ id, created: date,
  author: { accountId: 'operator' }, items: [{ field: 'status', fromString: from, toString: to }] });
const pages = entries => async startAt => ({ startAt, total: entries.length,
  values: entries.slice(startAt, startAt+1), isLast: startAt+1 >= entries.length });

test('verified Jira changelog recovers a direct or Waiting-to-Ready reopen with the webhook ID', async () => {
  const first = entry('1', 'Done', 'Waiting');
  const ready = entry('2', 'Waiting', 'Ready', '2026-12-21T00:02:00Z');
  assert.equal((await findVerifiedReopen(pages([first, ready]), close, 'Done', 'Ready')).eventId, '1');
  assert.equal((await findVerifiedReopen(pages([entry('3', 'Done', 'Ready')]), close, 'Done', 'Ready')).eventId, '3');
});

test('incomplete, stale, changed, unrelated and ambiguous histories fail closed', async () => {
  const first = entry('1', 'Done', 'Waiting');
  const second = entry('2', 'Waiting', 'Ready', '2026-12-21T00:02:00Z');
  for (const source of [
    pages([entry('1', 'Done', 'Ready', '2026-12-20T00:00:00Z')]),
    pages([first, entry('1', 'Waiting', 'Ready')]),
    pages([first, entry('2', 'Open', 'Ready')]),
    async startAt => ({ startAt, total: 2, values: [first], isLast: true }),
    async startAt => ({ startAt, total: startAt ? 3 : 2, values: [startAt ? second : first], isLast: false }),
  ]) assert.equal(await findVerifiedReopen(source, close, 'Done', 'Ready'), null);
});
