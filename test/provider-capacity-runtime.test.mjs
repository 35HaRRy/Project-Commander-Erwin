import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readingFreshness, parseQuotaReceiptHeaders, refreshQuotaReading, estimateCapacityTokens, quotaLimitError } from '../dist/provider-capacity-runtime.js';

const now = new Date('2026-12-31T10:00:00Z');
const before = (minutes) => new Date(+now - minutes*60_000);
test('reading age uses the successful reading, never the last dashboard refresh', () => {
  assert.equal(readingFreshness(before(4.99), now, false).state, 'current');
  assert.equal(readingFreshness(before(5), now, false).state, 'refresh-required');
  assert.equal(readingFreshness(before(15), now, false).state, 'estimate-warning');
  assert.equal(readingFreshness(before(60), now, false).state, 'unavailable');
  assert.equal(readingFreshness(null, now, false).state, 'unavailable');
  assert.equal(readingFreshness(before(60), now, true).state, 'estimate-warning');
  assert.equal(readingFreshness(new Date(+now+1000), now, false).state, 'unavailable');
});
test('trusted relay requires complete explicit five-hour and weekly receipt headers', async () => {
  const h = new Headers({
    'x-erwin-quota-5h-limit':'1000','x-erwin-quota-5h-remaining':'850','x-erwin-quota-5h-reset':'2026-12-31T12:00:00Z',
    'x-erwin-quota-week-limit':'10000','x-erwin-quota-week-remaining':'8000','x-erwin-quota-week-reset':'2027-01-01T00:00:00Z',
    'x-erwin-quota-observed-at':'2026-12-31T09:59:00Z',
  });
  assert.equal(parseQuotaReceiptHeaders(h, now).weeklyRemainingTokens, 8000);
  h.set('x-erwin-quota-week-remaining','10001'); assert.equal(parseQuotaReceiptHeaders(h, now), null);
  h.set('x-erwin-quota-week-remaining','8000'); h.delete('x-erwin-quota-observed-at'); assert.equal(parseQuotaReceiptHeaders(h, now), null);
  assert.equal(parseQuotaReceiptHeaders(new Headers({'x-ratelimit-remaining-tokens':'1000'}), now), null);
});
test('refresh via real HTTP response, no dashboard timestamp update or unsafe retry on ambiguous response', async () => {
  const {createServer} = await import('node:http');
  let reads=0;
  const server = createServer((_req,res)=>{reads++; res.writeHead(200,{
    'x-erwin-quota-5h-limit':'1000','x-erwin-quota-5h-remaining':'850','x-erwin-quota-5h-reset':'2026-12-31T12:00:00Z',
    'x-erwin-quota-week-limit':'10000','x-erwin-quota-week-remaining':'8000','x-erwin-quota-week-reset':'2027-01-01T00:00:00Z',
    'x-erwin-quota-observed-at':'2026-12-31T09:59:00Z',
  });res.end();});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  try {
    const url=`http://127.0.0.1:${server.address().port}/quota`;
    assert.equal((await refreshQuotaReading(url,now,{allowLoopback:true})).fiveHourRemainingTokens,850);
    assert.equal(reads,1);
    assert.equal(await refreshQuotaReading(url,now),null);
    assert.equal(reads,1);
  } finally { await new Promise(r=>server.close(r)); }
});
test('token reservation is conservative and cannot be inferred from missing/zero verified price', () => {
  assert.equal(estimateCapacityTokens(100, {inputMicrosPerMillionTokens:1_000_000,outputMicrosPerMillionTokens:5_000_000}),100);
  assert.equal(estimateCapacityTokens(1, {inputMicrosPerMillionTokens:3_000_000,outputMicrosPerMillionTokens:5_000_000}),1);
  assert.equal(estimateCapacityTokens(100, {inputMicrosPerMillionTokens:0,outputMicrosPerMillionTokens:5_000_000}),null);
  assert.equal(estimateCapacityTokens(100,undefined),null);
});
test('only explicit structured rate limit with reset is interpreted, safety/policy/unknown never retries on provider fallback', () => {
  assert.equal(quotaLimitError({code:-32000,message:'rate limit'}, now),null);
  assert.equal(quotaLimitError({code:-32000,data:{type:'safety_refusal',status:429,resetAt:'2026-12-31T12:00:00Z'}},now),null);
  assert.deepEqual(quotaLimitError({code:-32000,data:{type:'rate_limit_error',status:429,scope:'five-hour',resetAt:'2026-12-31T12:00:00Z'}},now),{scope:'five-hour',resetAt:'2026-12-31T12:00:00.000Z'});
  assert.equal(quotaLimitError({data:{type:'rate_limit_error',status:429,scope:'weekly',resetAt:'2026-12-31T09:00:00Z'}},now),null);
});

test('automatic timed retry is only for first-prompt native plan/implementation with known hard reset', async () => {
  const {providerCapacityRetryDelay}=await import('../dist/provider-capacity-retry.js');
  const error={cause:{type:'ProviderCapacityHeld',details:[{firstPrompt:true,reason:'five-hour-window-full',retryAfter:'2026-12-31T11:00:00Z'}]}};
  assert.equal(providerCapacityRetryDelay(error,+now,'plan'),3600000);
  assert.equal(providerCapacityRetryDelay(error,+now,'human-approval'),null);
  for(const reason of ['quota-reading-unavailable','task-paid-consent-required','weekly-pace-exceeded','role-denied','safety-refusal']) assert.equal(providerCapacityRetryDelay({type:'ProviderCapacityHeld',details:[{firstPrompt:true,reason,retryAfter:'2026-12-31T11:00:00Z'}]},+now,'implement'),null);
  assert.equal(providerCapacityRetryDelay({type:'ProviderCapacityHeld',details:[{firstPrompt:false,reason:'five-hour-window-full',retryAfter:'2026-12-31T11:00:00Z'}]},+now,'implement'),null);
});

test('production native admission refuses missing quota policy before ACP sends any prompt, including fixture flag', async () => {
  const {withModelCallAccounting,beginModelCall}=await import('../dist/model-call-accounting.js');
  const denied=[];let sent=0;
  const pool={async query(sql,values){
    if(sql.includes('ORDER BY (status'))return {rows:[{reservation_id:'reservation',step_number:4,status:'reserved',reserved_cost_micros:'10000',billing_mode:'subscription'}]};
    if(sql.includes('FROM provider_routing_models'))return {rows:[{input_rate:'1000000',output_rate:'2000000'}]};
    if(sql.includes('FROM provider_capacity_policies'))return {rows:[]};
    if(sql.includes('INSERT INTO model_call_admission_denials')){denied.push(values);return {rowCount:1};}
    if(sql.includes('SELECT 1 FROM model_call_costs'))return {rows:[]};
    throw Error('Unexpected query');
  }};
  const worker=withModelCallAccounting({async produceTaskPlan(){await beginModelCall('planner','claude-code','Sonnet','subscription');sent++;}},pool,()=>({activityId:'fixture'}),{ERWIN_DEPLOYMENT_MODE:'production',PC_ERWIN_TEST_UNCONFIGURED_CAPACITY:'true'});
  await assert.rejects(()=>worker.produceTaskPlan({jiraKey:'FIX-1',run:1,executionId:'run'},4),/capacity-policy-missing/);
  assert.equal(sent,0);assert.equal(denied.length,1);assert.equal(denied[0][5],'capacity-policy-missing');
});

test('configured production policy does not authorize an unbound subscription prompt', async () => {
  const {admitNativeCapacity}=await import('../dist/provider-capacity-admission.js');
  const pool={async query(sql){
    if(sql.includes('FROM provider_capacity_policies'))return {rows:[{provider:'openai',last_reading_at:new Date(),reliable_local_usage:true,quota_source:'token-estimate'}]};
    throw Error('Unbound account must be denied before eligibility or capacity reservation');
  }};
  await assert.rejects(()=>admitNativeCapacity(pool,{callId:'fixture',run:{jiraKey:'FIX-1',run:1},reservationId:'fixture',stepNumber:4,reservedMicros:10000,adapter:'codex',model:'gpt-5.1-codex',billingMode:'subscription'},{ERWIN_DEPLOYMENT_MODE:'production'}),/account-binding-required/);
});

test('scheduler pace hold persists one operator decision notification without a step reservation', async () => {
  const {observeSchedulerCapacity}=await import('../dist/provider-capacity-store.js');
  const row={provider:'openai',billing_choice:'subscription',quota_source:'token-estimate',reliable_local_usage:true,
    five_hour_limit_tokens:'100000',five_hour_used_tokens:'0',five_hour_window_started_at:before(60),five_hour_reset_at:new Date(+now+240*60000),
    weekly_limit_tokens:'1000000',weekly_used_tokens:'300000',week_started_at:before(24*60),weekly_reset_at:new Date(+now+6*24*60*60000),
    pace_buffer_percent:5,pace_status:'within-pace',active_pace_decision:null,last_reading_at:now,updated_at:now};
  let transitions=0,notifications=0;
  const client={async query(sql){
    if(sql.startsWith('SELECT * FROM provider_capacity_policies'))return {rows:[row]};
    if(sql.includes('FROM provider_capacity_steps'))return {rows:[]};
    if(sql.includes('UPDATE provider_capacity_policies')){transitions++;row.pace_status='awaiting-decision';return {rows:[row]};}
    if(sql.includes('INSERT INTO provider_capacity_notifications')){notifications++;return {rows:[{notification_id:'notification',provider:row.provider,event_type:'weekly-pace-exceeded',billing_choice:'subscription',reason:'hold',reset_at:row.weekly_reset_at,fallback_provider:null,details:{},created_at:now}]};}
    throw Error('Unexpected preflight database mutation: '+sql);
  }};
  for(let tick=0;tick<2;tick++)assert.equal((await observeSchedulerCapacity(client,'openai',now,'high',{jiraKey:'FIX-1',run:1})).status,'paused-for-pace-decision');
  assert.equal(row.pace_status,'awaiting-decision');assert.equal(transitions,1);assert.equal(notifications,1);
});

test('read-only admission carries native in-flight reservations through both virtual quota rollovers', async () => {
  const {readCapacityForAdmission}=await import('../dist/provider-capacity-store.js');
  const row={provider:'openai',billing_choice:'subscription',quota_source:'token-estimate',reliable_local_usage:true,
    five_hour_limit_tokens:'100',five_hour_used_tokens:'90',five_hour_window_started_at:before(301),five_hour_reset_at:before(1),
    weekly_limit_tokens:'75',weekly_used_tokens:'50',week_started_at:before(7*24*60+1),weekly_reset_at:before(1),
    pace_buffer_percent:5,pace_status:'within-pace',active_pace_decision:null,last_reading_at:now,updated_at:now};
  const inFlight={assigned_provider:'openai',estimated_tokens:'100',started_at:before(10),native_call_id:'native'};
  const db={async query(sql){
    if(sql.startsWith('SELECT * FROM provider_capacity_policies'))return {rows:[row]};
    if(sql.includes('FROM provider_capacity_steps'))return {rows:[inFlight]};
    throw Error('Read-only preflight must not mutate policy');
  }};
  assert.equal((await readCapacityForAdmission(db,'openai',now)).reason,'five-hour-window-full');
  inFlight.estimated_tokens='60';
  assert.equal((await readCapacityForAdmission(db,'openai',now)).reason,'interactive-reserve-reached');
  inFlight.native_call_id=null;
  assert.equal((await readCapacityForAdmission(db,'openai',now)).status,'allowed');
});

test('fallback defaults to controlled, explicit settings never enable paid or unpristine fallback',async()=>{
  const {defaultFallbackSettings,validateFallbackSettings,fallbackDenialProof}=await import('../dist/provider-fallback-policy.js');
  assert.deepEqual(defaultFallbackSettings(),{revision:0,mode:'controlled',candidates:[]});
  const candidate={role:'planner',adapter:'codex',model:'gpt-5.1-codex',accountAlias:'fixture'};
  for(const mode of ['new-run','controlled','automatic']) assert.equal(validateFallbackSettings({mode,candidates:[candidate]}).mode,mode);
  assert.throws(()=>validateFallbackSettings({mode:'automatic',candidates:[{...candidate,billing:'paid-api'}]}));
  assert.throws(()=>validateFallbackSettings({mode:'automatic',candidates:[candidate,candidate]}));
  const proof={type:'ProviderCapacityHeld',details:[{reason:'five-hour-window-full',firstPrompt:true,denialCallId:'11111111-1111-4111-8111-111111111111'}]};
  assert.equal(fallbackDenialProof(proof,'plan')?.callId,'11111111-1111-4111-8111-111111111111');
  assert.equal(fallbackDenialProof(proof,'verify'),null);
  assert.equal(fallbackDenialProof({...proof,details:[{...proof.details[0],reason:'verified-provider-outage'}]},'plan')?.reason,'verified-provider-outage');
  for (const reason of ['safety-refusal','policy-denied','quota-reading-unavailable','weekly-pace-exceeded','task-paid-consent-required']) assert.equal(fallbackDenialProof({...proof,details:[{...proof.details[0],reason}]},'plan'),null);
  assert.equal(fallbackDenialProof({...proof,details:[{...proof.details[0],firstPrompt:false}]},'plan'),null);
});

test('authoritative reset replaces an unverified local estimate but preserves conflicting still-active full receipts',async()=>{
  const {authoritativeLimitReset}=await import('../dist/provider-capacity-runtime.js');
  const estimated=new Date('2027-01-04T00:00:00Z'),actual=new Date('2027-01-02T00:00:00Z');
  assert.deepEqual(authoritativeLimitReset('token-estimate',estimated,null,actual,now),actual);
  assert.deepEqual(authoritativeLimitReset('provider-reading',estimated,null,actual,now),estimated);
  assert.deepEqual(authoritativeLimitReset('token-estimate',estimated,new Date('2027-01-03T00:00:00Z'),actual,now),new Date('2027-01-03T00:00:00Z'));
});
