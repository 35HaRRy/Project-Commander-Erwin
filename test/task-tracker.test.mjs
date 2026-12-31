import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TelemetryExporter, currentTelemetry } from '../dist/telemetry.js';
import { withWorkerTelemetry } from '../dist/worker-telemetry.js';
const run = { jiraKey: 'ALPHA-1', run: 2, workflowId: 'jira-lead/ALPHA-1/2', executionId: '471226db-558a-45c8-82eb-64a07af1203f' };
const taskId = '6f0f6c64-58c2-41db-94a6-59a1b99cb336';

test('worker telemetry resolves stable task id without changing Run reference or work on telemetry lookup failure', async () => {
  const exporter = new TelemetryExporter('http://localhost:4318/v1/traces', async () => new Response('{}'));
  const wrapped = withWorkerTelemetry({ async work() {
    return currentTelemetry()?.run;
  } }, exporter, () => ({ activityId: '1', attempt: 1 }), async (reference) => {
    assert.equal(reference, run.jiraKey);
    return taskId;
  });
  assert.equal((await wrapped.work(run)).taskId, taskId);
  assert.equal((await wrapped.work(run)).jiraKey, run.jiraKey);
  const offline = withWorkerTelemetry({ async work() { return 42; } }, exporter,
    () => ({ activityId: '2', attempt: 1 }), async () => { throw new Error('identity DB unreachable'); });
  assert.equal(await offline.work(run), 42);
  await exporter.flush();
});

test('stable proposal identity is source task scoped, tracker and Run independent', async () => {
  const { trackerProposalIdentity } = await import('../dist/task-tracker.js');
  const fingerprint = 'a'.repeat(64);
  assert.match(trackerProposalIdentity(taskId, fingerprint), /^[a-f0-9]{64}$/);
  assert.equal(trackerProposalIdentity(taskId, fingerprint), trackerProposalIdentity(taskId, fingerprint));
  assert.notEqual(trackerProposalIdentity(taskId, fingerprint), trackerProposalIdentity('e3e5be8a-f468-4577-b15e-77da4db4df57', fingerprint));
});

test('step comment delivery appends distinct steps and reconciles uncertain delivery without blind POST or legacy edits', async () => {
  const { syncTrackerStepComments, trackerCommentProperty } = await import('../dist/task-tracker.js');
  const comments = [{ id:'legacy', properties: [{ key:'pc-erwin-run', value:{workflowId:run.workflowId} }] }];
  const evidence = [{ stepNumber:1, step:'intake', outcome:'succeeded' }, {stepNumber:2,step:'triage',outcome:'succeeded'}, {stepNumber:3,step:'clarity-gate',outcome:'started'}];
  const ledger = new Set();
  const delivered = new Set();
  let posts = 0;
  let hide = false;
  const store = {
    async reserve(_run, step) { if (ledger.has(step)) return false; ledger.add(step); return true; },
    async release(_run, step) { ledger.delete(step); },
    async delivered(_run, step) { delivered.add(step); },
  };
  const tracker = {
    async listComments() { return comments.filter(c => !hide || c.id === 'legacy'); },
    async appendComment(_reference, body) {
      posts++;
      comments.push({id:String(posts), ...body});
      if (posts === 1) { hide = true; throw new Error('response lost'); }
    },
    async editComment() { assert.fail('append-only progress must never edit legacy or old step comments'); },
  };
  await assert.rejects(() => syncTrackerStepComments({tracker,store,run,taskId,evidence,historyUrl:'https://app.example.test/run',verifyOwnership:async()=>true}), /response lost/);
  await syncTrackerStepComments({tracker,store,run,taskId,evidence,historyUrl:'https://app.example.test/run',verifyOwnership:async()=>true});
  assert.equal(posts, 2);
  assert.equal(delivered.has(2), false);
  hide = false;
  await syncTrackerStepComments({tracker,store,run,taskId,evidence,historyUrl:'https://app.example.test/run',verifyOwnership:async()=>true});
  assert.equal(posts,2);
  assert.deepEqual([...delivered].sort(),[1,2,3]);
  assert.deepEqual(comments.slice(1).map(c => c.properties.find(p=>p.key===trackerCommentProperty).value.stepNumber), [2,3]);
});

test('same proposal across reopened Runs reuses prior target and notification but records current Run', async () => {
  const { inMemoryAgentTaskProposalStore, processAgentTaskProposals } = await import('../dist/agent-task-proposals.js');
  const store = inMemoryAgentTaskProposalStore();
  const proposal = { kind: 'prerequisite', title: 'Prerequisite package', summary: 'Missing package' };
  let created = 0, notified = 0;
  const jira = {
    async searchSimilar() { return []; },
    async createProposal() { created++; return {key:'ALPHA-100'}; },
    async ensureProposalState() { return {status:'Awaiting Human', labels:['disengaged']}; },
  };
  const deps = {store, jira, notifier:{async notify(){notified++;}},supervisor:'operator'};
  await processAgentTaskProposals({...run,run:1,workflowId:'jira-lead/ALPHA-1/1'},[proposal],deps);
  await processAgentTaskProposals(run,[proposal],deps);
  assert.equal(created,1);
  assert.equal(notified,1);
  assert.equal((await store.list(run))[0].createdTaskKey,'ALPHA-100');
});

test('definite tracker rejection releases proposal retry without bypassing uncertain delivery reconciliation', async () => {
  const { inMemoryAgentTaskProposalStore, processAgentTaskProposals, RejectedAgentTaskCreateError } = await import('../dist/agent-task-proposals.js');
  const store = inMemoryAgentTaskProposalStore();
  const proposal = {kind:'prerequisite',title:'Resolve dependency',summary:'Package unavailable'};
  let attempts=0;
  const deps={store,jira:{
    async searchSimilar(){return [];},
    async createProposal(){if(++attempts===1)throw new RejectedAgentTaskCreateError('HTTP 429'); return {key:'ALPHA-22'};},
    async ensureProposalState(){return {status:'Awaiting Human',labels:['disengaged']};},
  },notifier:{async notify(){}},supervisor:'synthetic'};
  await assert.rejects(()=>processAgentTaskProposals(run,[proposal],deps), /429/);
  assert.equal((await store.list(run))[0].status,'create-rejected');
  assert.equal((await processAgentTaskProposals(run,[proposal],deps)).results[0].createdTaskKey,'ALPHA-22');
  assert.equal(attempts,2);
});

test('ownership changing after reservation prevents the external step comment and releases unsent intent', async () => {
  const { syncTrackerStepComments } = await import('../dist/task-tracker.js');
  let verifies=0, released=false;
  await syncTrackerStepComments({
    tracker:{async listComments(){return [];},async appendComment(){assert.fail('Must not POST after ownership changed');}},
    store:{async reserve(){return true;},async release(){released=true;},async delivered(){assert.fail('not delivered');}},
    run,taskId,evidence:[{stepNumber:2,step:'triage',outcome:'started'}],historyUrl:'https://example.invalid/run',
    verifyOwnership:async()=>++verifies<3,
  });
  assert.equal(released,true);
});

test('final report definite connection failures release reservation and retry safely', async () => {
  const { jiraPostMergeClient } = await import('../dist/github-post-merge.js');
  for (const code of ['ECONNREFUSED','ENOTFOUND','EAI_AGAIN']) {
    let reserved=false, delivered=false, attempts=0, status='In Progress';
    const commentDelivery={
      async reserve(){if(reserved)return false; reserved=true; return true;},
      async release(){reserved=false;},async delivered(){delivered=true;},
    };
    const client=jiraPostMergeClient({baseUrl:'https://jira.example.invalid',authorization:'Basic synthetic',runField:'customfield_10001'},
      async(url,opts={})=>{
        const path=new URL(url).pathname,method=opts.method??'GET';
        if(path.endsWith('/comment')&&method==='GET')return Response.json({total:0,comments:[]});
        if(path.endsWith('/comment')&&method==='POST'){
          if(++attempts===1)throw new TypeError('fetch failed',{cause:{code}});
          return Response.json({id:'1'},{status:201});
        }
        if(path.endsWith('/transitions')&&method==='GET')return Response.json({transitions:[{id:'done',to:{name:'Done'}}]});
        if(path.endsWith('/transitions')&&method==='POST'){status='Done';return new Response(null,{status:204});}
        return Response.json({key:run.jiraKey,fields:{customfield_10001:run.run,status:{name:status}}});
      });
    const input={run,outcome:'merged',summary:'fixture report',summaryUrl:'https://example.invalid/report',reportSha256:'a'.repeat(64),commentDelivery};
    await assert.rejects(()=>client.closeRun(input),/response was received/);
    assert.equal(reserved,false,code);
    assert.equal((await client.closeRun(input)).commentId,'1');
    assert.equal(delivered,true);
    assert.equal(attempts,2);
  }
});

test('Jira proposal adapter proves connection refused is an unsent create, not an ambiguous one', async () => {
  const { createJiraAgentTaskClient, RejectedAgentTaskCreateError } = await import('../dist/agent-task-proposals.js');
  const client=createJiraAgentTaskClient({baseUrl:'https://jira.example.invalid',projectKey:'ALPHA',
    authorization:'Basic synthetic',runField:'customfield_10001',
    send:async()=>{throw new TypeError('connection failed',{cause:{code:'ECONNREFUSED'}});}});
  await assert.rejects(()=>client.createProposal({fingerprint:'a'.repeat(64),title:'fixture',summary:'fixture',labels:['disengaged']}),
    error=>error instanceof RejectedAgentTaskCreateError);
});
