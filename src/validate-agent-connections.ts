import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { validateAgentConnections } from './acp-validation.js';

function heartbeatInterval(): number | undefined {
  const raw = process.env.ACP_HEARTBEAT_INTERVAL_MS;
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 60_000) {
    throw new Error('ACP_HEARTBEAT_INTERVAL_MS must be an integer between 1 and 60000.');
  }
  return value;
}

async function main() {
  const [configPath, recordPath, ...rest] = process.argv.slice(2);
  if (!configPath || !recordPath || rest.length || resolve(configPath) === resolve(recordPath)) {
    throw new Error('Usage: node dist/validate-agent-connections.js <connections.json> <validation-record.json> (use different files).');
  }
  let input: unknown;
  try {
    input = JSON.parse(await readFile(configPath, 'utf8'));
  } catch {
    throw new Error('Could not read the agent connection settings as JSON.');
  }
  const record = await validateAgentConnections(input, { heartbeatIntervalMs: heartbeatInterval() });
  const temporary = join(dirname(recordPath), `.agent-validation-${randomUUID()}.json`);
  try {
    await writeFile(temporary, JSON.stringify(record, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temporary, recordPath);
  } catch {
    throw new Error('Could not save the validation record; check the output path and permissions.');
  } finally {
    await rm(temporary, { force: true });
  }
  console.log(JSON.stringify({ validation: 'completed', record }));
  return record.connections.every((connection) => connection.status === 'available') ? 0 : 1;
}

main().then((exitCode) => {
  process.exitCode = exitCode;
}).catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 2;
});
