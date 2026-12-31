import { defineSignal, defineQuery, setHandler, condition } from '@temporalio/workflow';
const release = defineSignal('releaseRestoredFixture');
const ready = defineQuery('restoredFixtureReady');
export async function temporalRecoveryFixture(input) {
  let result = null;
  setHandler(release, value => { result = value; });
  setHandler(ready, () => input);
  await condition(() => result !== null);
  return { input, result };
};
