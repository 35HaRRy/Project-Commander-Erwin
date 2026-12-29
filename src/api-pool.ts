import { Pool, type PoolClient } from 'pg';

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
    const checkedOut = this.#checkOut();
    if (!callback) return checkedOut;
    checkedOut.then(
      (client) => callback(undefined, client, client.release),
      (error: Error) => callback(error, undefined, () => undefined),
    );
  }

  async #checkOut(): Promise<PoolClient> {
    for (;;) {
      const client = await super.connect();
      if (!this.#used.has(client)) {
        this.#used.add(client);
        return client;
      }
      const ignoreDisconnect = () => undefined;
      client.on('error', ignoreDisconnect);
      try {
        await client.query('SELECT 1');
        return client;
      } catch (error) {
        client.release(error as Error);
      } finally {
        client.off('error', ignoreDisconnect);
      }
    }
  }
}

export function createApiPool(connectionString: string | undefined, onIdleError: (error: Error) => void): Pool {
  const pool = new CheckedPool({ connectionString });
  pool.on('error', onIdleError);
  return pool;
}
