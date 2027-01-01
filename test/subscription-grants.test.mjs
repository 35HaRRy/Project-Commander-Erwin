import assert from 'node:assert/strict';
import { test } from 'node:test';
import { subscriptionGrantPermits, normalizeSubscriptionGrant } from '../dist/subscription-grants.js';

const owner = {userId:'fixture-owner', active:true, globalRole:null, projectKeys:['ALPHA','BETA']};
const grant = (mode, projectKeys=[]) => ({ ownerUserId:'fixture-owner', mode, projectKeys });
test('no ownership or no grant never admits a project', () => {
  assert.equal(subscriptionGrantPermits(null,owner,'ALPHA'),false);
  assert.equal(subscriptionGrantPermits(grant('selected-projects'),owner,'ALPHA'),false);
  assert.equal(subscriptionGrantPermits(grant('no-project-access'),owner,'ALPHA'),false);
});
test('selected and all-my-projects never admit projects beyond current owner membership', () => {
  assert.equal(subscriptionGrantPermits(grant('selected-projects',['ALPHA']),owner,'ALPHA'),true);
  assert.equal(subscriptionGrantPermits(grant('selected-projects',['ALPHA']),owner,'BETA'),false);
  assert.equal(subscriptionGrantPermits(grant('all-my-projects'),owner,'BETA'),true);
  assert.equal(subscriptionGrantPermits(grant('all-my-projects'),owner,'OTHER'),false);
  assert.equal(subscriptionGrantPermits(grant('selected-projects',['OTHER']),owner,'OTHER'),false);
});
test('disabled, missing, different owners and invalid scope fail closed', () => {
  assert.equal(subscriptionGrantPermits(grant('all-my-projects'), {...owner, active:false}, 'ALPHA'), false);
  assert.equal(subscriptionGrantPermits(grant('all-my-projects'), {...owner, userId:'another'}, 'ALPHA'), false);
  assert.equal(subscriptionGrantPermits(grant('all-my-projects'), null,'ALPHA'),false);
  assert.equal(subscriptionGrantPermits(grant('all-my-projects'), owner,'alpha'),false);
});
test('normalize rejects unknown modes, overbroad selections and project selectors', () => {
  assert.deepEqual(normalizeSubscriptionGrant('selected-projects',['ALPHA','ALPHA']),{mode:'selected-projects',projectKeys:['ALPHA']});
  assert.throws(()=>normalizeSubscriptionGrant('all-my-projects',['ALPHA']));
  assert.throws(()=>normalizeSubscriptionGrant('no-project-access',['ALPHA']));
  assert.throws(()=>normalizeSubscriptionGrant('selected-projects',['*']));
  assert.throws(()=>normalizeSubscriptionGrant('unknown',[]));
});
