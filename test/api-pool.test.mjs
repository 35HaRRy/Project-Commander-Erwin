import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import test from 'node:test';
import { createApiPool } from '../dist/api-pool.js';

const message = (type, body = Buffer.alloc(0)) => {
  const header = Buffer.alloc(5);
  header.write(type);
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
};
const ready = message('Z', Buffer.from('I'));
const authenticated = Buffer.concat([message('R', Buffer.alloc(4)), ready]);
const selected = Buffer.concat([message('C', Buffer.from('SELECT 0\0')), ready]);
const terminated = message('E', Buffer.from(
  'SFATAL\0VFATAL\0C57P01\0Mterminating connection due to administrator command\0\0',
));

// Each reply is one write, so a disconnect can reach the client together with the message before it.
async function poolAgainst(t, replies) {
  const server = createServer((socket) => {
    const pending = [...replies];
    socket.on('error', () => undefined);
    socket.on('data', () => { if (pending.length) socket.write(pending.shift()); });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const pool = createApiPool(`postgres://test@127.0.0.1:${server.address().port}/test`, () => undefined);
  t.after(() => { server.close(); });
  return pool;
}

test('a disconnect that arrives with a new connection fails only that request', async (t) => {
  const pool = await poolAgainst(t, [Buffer.concat([authenticated, terminated])]);
  await assert.rejects(pool.query('SELECT 1'), { code: '57P01' });
  assert.equal(pool.totalCount, 0);
});

test('a disconnect that arrives with the reuse check fails only that request', async (t) => {
  const pool = await poolAgainst(t, [authenticated, selected, Buffer.concat([selected, terminated])]);
  await pool.query('SELECT 1');
  await assert.rejects(pool.query('SELECT 2'), { code: '57P01' });
  assert.equal(pool.totalCount, 0);
});
