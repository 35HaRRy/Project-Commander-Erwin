// The package and Temporal workflow bundler load this fixture as CommonJS.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { defineSignal, defineQuery, setHandler, condition } = require('@temporalio/workflow');
const release = defineSignal('releaseRestoredFixture');
const ready = defineQuery('restoredFixtureReady');
async function temporalRecoveryFixture(input) {
  let result = null;
  setHandler(release, value => { result = value; });
  setHandler(ready, () => input);
  await condition(() => result !== null);
  return { input, result };
};

module.exports = { temporalRecoveryFixture };
