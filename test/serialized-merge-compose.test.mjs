import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { test } from 'node:test';

function workerNode(script) {
  return execFileSync('docker', ['compose', 'exec', '-T', 'worker', 'node', '--input-type=module', '-'],
    { encoding: 'utf8', timeout: 20_000, input: script }).trim();
}

test('postgres serialized merge lanes admit one active merge per target branch across connections', () => {
  const suffix = randomInt(100000, 1000000);
  const script = `
    import { randomUUID } from 'node:crypto';
    import { createRequire } from 'node:module';
    const require = createRequire(import.meta.url);
    const { Pool } = require('pg');
    const { pgSerializedMergeStore } = require('./dist/serialized-merge-store.js');
    const suffix = '${suffix}';
    const sha = (letter) => letter.repeat(40);
    const repository = 'example/serialized-' + suffix.toLowerCase();
    const runIdentity = (name) => ({
      jiraKey: 'SM' + suffix + '-' + name,
      run: 1,
      workflowId: 'lead/SM' + suffix + '-' + name + '/1',
      executionId: randomUUID(),
    });
    const recordInput = (number, branch, targetBranch) => ({
      laneKey: repository + '#' + targetBranch,
      repository,
      targetBranch,
      laneStatus: 'waiting',
      queuePosition: 0,
      status: 'queued',
      currentRound: 1,
      target: {
        number,
        url: 'https://github.example.test/' + repository + '/pull/' + number,
        title: 'serialized merge compose fixture',
        branch,
        baseBranch: targetBranch,
      },
      protection: {
        protected: true,
        mergeQueueConfigured: false,
        strictRequiredChecks: true,
        requiredChecks: [{ context: 'test', appId: 1 }],
      },
      attempts: [],
      approvedRevision: sha('1'),
      approvedBy: 'U123456',
      targetSha: sha('a'),
      mergeHeadSha: null,
      mergedRevision: null,
      mergeCommitSha: null,
      detail: 'waiting',
    });
    const poolA = new Pool({ connectionString: 'postgresql://event_writer:local-event-writer@postgres:5432/erwin' });
    const poolB = new Pool({ connectionString: 'postgresql://event_writer:local-event-writer@postgres:5432/erwin' });
    try {
      const storeA = pgSerializedMergeStore(poolA);
      const storeB = pgSerializedMergeStore(poolB);
      const firstRun = runIdentity('ONE');
      const secondRun = runIdentity('TWO');
      const [first, second] = await Promise.all([
        storeA.enqueue(firstRun, recordInput(42, 'pc-erwin/sm-one/1', 'main')),
        storeB.enqueue(secondRun, recordInput(43, 'pc-erwin/sm-two/1', 'main')),
      ]);
      const laneStatuses = [first.laneStatus, second.laneStatus].sort();
      if (laneStatuses.join(',') !== 'active,waiting') throw new Error('competing lane admission was not exactly one active and one waiting: ' + laneStatuses.join(','));
      const active = first.laneStatus === 'active' ? first : second;
      const waiting = first.laneStatus === 'active' ? second : first;
      const activeRun = first.laneStatus === 'active' ? firstRun : secondRun;
      const waitingRun = first.laneStatus === 'active' ? secondRun : firstRun;
      const independentRun = runIdentity('RELEASE');
      const independent = await storeB.enqueue(independentRun, recordInput(44, 'pc-erwin/sm-release/1', 'release'));
      if (independent.laneStatus !== 'active') throw new Error('an independent target branch did not progress while main was active');

      await storeA.finish(activeRun, {
        ...active,
        status: 'merged',
        laneStatus: 'completed',
        mergedRevision: active.approvedRevision,
        mergeCommitSha: sha('c'),
        detail: 'merged fixture',
      });
      const admitted = await storeB.refreshAdmission(waitingRun);
      if (admitted?.laneStatus !== 'active') throw new Error('oldest waiting lane was not promoted after completion');
      if ((admitted?.queuePosition ?? 0) <= 0) throw new Error('durable queue position was not preserved during admission');

      const restartedPool = new Pool({ connectionString: 'postgresql://event_writer:local-event-writer@postgres:5432/erwin' });
      try {
        const restartedStore = pgSerializedMergeStore(restartedPool);
        const durable = await restartedStore.read(waitingRun);
        if (durable?.laneStatus !== 'active' || durable.targetSha !== sha('a')) {
          throw new Error('a fresh store connection could not resume the durable active lane');
        }
      } finally {
        await restartedPool.end();
      }
      const retargetRun = runIdentity('RETARGET');
      const oldRetarget = await storeA.enqueue(retargetRun, recordInput(45, 'pc-erwin/sm-retarget/1', 'retarget-old'));
      if (oldRetarget.laneStatus !== 'active') throw new Error('retarget fixture did not start active in its independent lane');
      await storeA.finish(retargetRun, { ...oldRetarget, status: 'failed', laneStatus: 'released', detail: 'retargeted before merge' });
      const retargeted = await storeB.enqueue(retargetRun, recordInput(45, 'pc-erwin/sm-retarget/1', 'retarget-new'));
      if (retargeted.laneKey !== repository + '#retarget-new' || retargeted.targetBranch !== 'retarget-new' || retargeted.laneStatus !== 'active') {
        throw new Error('terminal retarget did not move into the new production target lane: ' + JSON.stringify(retargeted));
      }
      console.log('ok');
    } finally {
      await poolA.end();
      await poolB.end();
    }
  `;
  assert.equal(workerNode(script), 'ok');
});
