import { Pool, type PoolClient } from 'pg';
import { resolvePoolConfig, type PoolProfileName } from './db-pool';

type ConnectCallback = Parameters<Pool['connect']>[0];

/**
 * Checks a reused connection before handing it out. PostgreSQL can close an idle connection before
 * Node reads the notice, and the pool would otherwise give that dead connection to a request.
 * Only the check runs again on another connection; a caller's statement is never replayed.
 */
class CheckedPool extends Pool {
  readonly #used = new WeakSet<PoolClient>();

  override connect(): Promise<PoolClient>;
  override connect(callback: ConnectCallback): void;
  override connect(callback?: ConnectCallback): Promise<PoolClient> | void {
    if (!callback) {
      return new Promise((resolve, reject) => {
        this.connect((error, client) => (client ? resolve(client) : reject(error)));
      });
    }
    // Hand the client over synchronously: a disconnect in the same socket read needs the caller's error listener.
    super.connect((error, client, release) => {
      if (!client || !this.#used.has(client)) {
        if (client) this.#used.add(client);
        callback(error, client, release);
        return;
      }
      const ignoreDisconnect = () => undefined;
      client.on('error', ignoreDisconnect);
      client.query('SELECT 1', (checkError) => {
        client.off('error', ignoreDisconnect);
        if (!checkError) {
          callback(undefined, client, release);
          return;
        }
        release(checkError);
        this.connect(callback);
      });
    });
  }
}

export function createApiPool(
  connectionString: string | undefined,
  onIdleError: (error: Error) => void,
  profile: PoolProfileName = 'api',
  env: NodeJS.ProcessEnv = process.env,
): Pool {
  const pool = new CheckedPool(resolvePoolConfig(profile, { connectionString }, env));
  pool.on('error', onIdleError);
  return pool;
}
