import { NativeConnection, Worker } from '@temporalio/worker';
import { Pool } from 'pg';
import { createActivities } from './activities';
import { taskQueue } from './contracts';

async function main() {
  const connection = await NativeConnection.connect({ address: process.env.TEMPORAL_ADDRESS });
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  pool.on('error', (error: Error) => console.error('Idle PostgreSQL connection lost', error));
  try {
    const worker = await Worker.create({
      connection,
      taskQueue,
      workflowsPath: require.resolve('./workflows'),
      activities: createActivities(pool),
    });
    await worker.run();
  } finally {
    await Promise.all([pool.end(), connection.close()]);
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
