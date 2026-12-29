import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createApiPool } from './dist/api-pool.js';

const connectionString = process.env.DATABASE_URL;
const terminate = `
  const { Client } = require('pg');
  (async () => {
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    for (const pid of process.argv.slice(1)) await client.query('SELECT pg_terminate_backend($1)', [pid]);
    await client.end();
  })();`;
const pool = createApiPool(connectionString, () => undefined);

async function warm(count) {
  const clients = await Promise.all(Array.from({ length: count }, () => pool.connect()));
  const pids = [];
  for (const client of clients) pids.push((await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
  for (const client of clients) client.release();
  return pids;
}

// Blocks the event loop, so the pool cannot yet know that its idle connections are gone.
const disconnect = (pids) => execFileSync(process.execPath, ['-e', terminate, ...pids.map(String)]);

try {
  for (const checkout of [
    () => pool.query('SELECT pg_backend_pid() AS pid'),
    async () => {
      const client = await pool.connect();
      try { return await client.query('SELECT pg_backend_pid() AS pid'); } finally { client.release(); }
    },
  ]) {
    const dead = await warm(3);
    disconnect(dead);
    const { rows } = await checkout();
    assert.ok(!dead.includes(rows[0].pid));
  }

  await assert.rejects(pool.query('SELECT 1/0'), { code: '22012' });

  const victims = await warm(1);
  const inFlight = pool.query('SELECT pg_sleep(30)');
  await new Promise((resolve) => setTimeout(resolve, 200));
  disconnect(victims);
  await assert.rejects(inFlight, { code: '57P01' }, 'an in-flight statement must fail, never be replayed');
  console.log('Checkout skipped terminated connections and in-flight statements were not replayed');
} finally {
  await pool.end();
}
