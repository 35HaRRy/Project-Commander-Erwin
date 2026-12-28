import assert from 'node:assert/strict';
import { Client, Connection, WorkflowFailedError } from '@temporalio/client';
import { Worker } from '@temporalio/worker';
import { steps } from './contracts';

async function main() {
  const [workflowId, executionId, failedId, independentId] = process.argv.slice(2);
  assert.ok(workflowId && executionId && failedId && independentId, 'Expected workflow ID, execution ID, failed ID and independent ID');
  const connection = await Connection.connect({ address: process.env.TEMPORAL_ADDRESS });
  try {
    const { workflow } = new Client({ connection });
    const resumed = workflow.getHandle(workflowId, executionId);
    await Promise.all([
      resumed.result(),
      assert.rejects(workflow.getHandle(failedId).result(), WorkflowFailedError),
      workflow.getHandle(independentId).result(),
    ]);
    const history = await resumed.fetchHistory();
    const events = history.events ?? [];
    const activityTypes = new Map(
      events.filter((event) => event.activityTaskScheduledEventAttributes)
        .map((event) => [event.eventId?.toString(), event.activityTaskScheduledEventAttributes?.activityType?.name ?? '']),
    );
    const activities = events.filter((event) => event.activityTaskStartedEventAttributes)
      .map((event) => ({
        attempt: event.activityTaskStartedEventAttributes?.attempt,
        type: activityTypes.get(event.activityTaskStartedEventAttributes?.scheduledEventId?.toString()) ?? '',
      }));
    const postMergeProbes = activities.filter(({ type }) => ['completePostMerge', 'closeMergedRun'].includes(type));
    assert.ok(postMergeProbes.filter(({ type }) => type === 'closeMergedRun').length <= 1);
    assert.ok(postMergeProbes.filter(({ type }) => type === 'completePostMerge').length <= 1);
    assert.ok(postMergeProbes.every(({ attempt }) => attempt === 1));
    const versionProbes = activities.filter(({ type }) => type === 'recordRunWorkflowVersion');
    assert.ok(versionProbes.length <= 1);
    assert.ok(versionProbes.every(({ attempt }) => attempt === 1));
    const stepActivities = activities.filter(({ type }) => !['completePostMerge', 'closeMergedRun', 'recordRunWorkflowVersion'].includes(type));
    const attempts = stepActivities.map(({ attempt }) => attempt);
    const implementIndex = steps.indexOf('implement');
    const pinOffset = attempts.length === steps.length * 3 + 2 ? 1 : 0;
    assert.equal(attempts.length, steps.length * 3 + 1 + pinOffset);
    assert.deepEqual(attempts.slice(pinOffset), steps.flatMap((step, index) => {
      if (index === implementIndex) return [1, 2, 1];
      return step === 'plan' ? [1, 1, 1, 1] : [1, 1, 1];
    }));
    await Worker.runReplayHistory({ workflowsPath: require.resolve('./workflows') }, history, workflowId);
    console.log(`Temporal history replay passed for ${workflowId} (${executionId}); implement succeeded on attempt ${attempts[pinOffset + implementIndex * 3 + 1]}`);
  } finally {
    await connection.close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
