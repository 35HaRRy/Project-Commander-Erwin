import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { jiraTaskReference, pgTaskIdentityStore, pgTrackerStepCommentStore, syncTrackerStepComments } from '/app/dist/task-tracker.js';
import { processAgentTaskProposals, pgAgentTaskProposalStore } from '/app/dist/agent-task-proposals.js';
import { readTimeline, recordStart, recordOutcome } from '/app/dist/events.js';
import { jiraPostMergeClient } from '/app/dist/github-post-merge.js';

const writerUrl = process.env.DATABASE_URL;
const maintenanceUrl = 'postgresql://maintenance_writer:local-maintenance-writer@postgres:5432/erwin';
const a = new Pool({ connectionString: writerUrl, max: 1 });
const b = new Pool({ connectionString: writerUrl, max: 1 });
const m = new Pool({ connectionString: maintenanceUrl, max: 2 });
const owner = new Pool({connectionString:'postgresql://erwin:local-postgres@postgres:5432/erwin'});
const project = 'TRK' + randomUUID().slice(0,8).toUpperCase();
const reference = project + '-1';
const ref = jiraTaskReference(reference);
const identity = number => ({jiraKey:reference, run:number, workflowId:`jira-lead/${reference}/${number}`,executionId:randomUUID()});
const run = identity(1), nextRun = identity(2);
try {
  const [first, second] = await Promise.all([
    pgTaskIdentityStore(a).ensure(ref,'12345'), pgTaskIdentityStore(b).ensure(ref,'12345'),
  ]);
  assert.equal(first.taskId,second.taskId);
  // Exercise both unique indexes in repeated true two-pool races rather than
  // relying on one scheduler interleaving; a conflicting reference must fail.
  for(let n=2;n<=12;n++){
    const refN=jiraTaskReference(project+'-'+n), idN='fixture-'+n;
    const [left,right]=await Promise.all([pgTaskIdentityStore(a).ensure(refN,idN),pgTaskIdentityStore(b).ensure(refN,idN)]);
    assert.equal(left.taskId,right.taskId);
  }
  await assert.rejects(()=>pgTaskIdentityStore(b).ensure(jiraTaskReference(project+'-99'),'12345'),/identity changed/);
  assert.equal(await pgTaskIdentityStore(a).find(jiraTaskReference(project+'-99')),null);
  const unbound=jiraTaskReference(project+'-98');
  const stableUnbound=await pgTaskIdentityStore(a).ensure(unbound);
  await assert.rejects(()=>pgTaskIdentityStore(b).ensure(unbound,'12345'),/identity changed/);
  assert.equal((await pgTaskIdentityStore(a).find(unbound)).taskId,stableUnbound.taskId);
  assert.equal((await pgTaskIdentityStore(a).find(unbound)).externalId,null);
  // Repository rename changes mutable Project routing metadata only.
  await owner.query(`INSERT INTO project_lifecycle(project_key,repository,lifecycle_status,intake_enabled,settings,workspace_root,credential_namespace,readiness)
    VALUES ($1,$2,'retired',false,$3,$4,$5,'{"canAcceptWork":false}')`,
    [project,'org/old-'+project.toLowerCase(),JSON.stringify({jira:{baseUrl:'http://127.0.0.1:1',projectKey:project}}),'/tmp/'+project,project.toLowerCase()]);
  await owner.query('UPDATE project_lifecycle SET repository=$2 WHERE project_key=$1',[project,'org/renamed-'+project.toLowerCase()]);
  assert.equal((await pgTaskIdentityStore(a).find(ref)).taskId,first.taskId);
  assert.equal((await pgTaskIdentityStore(m).find(ref)).taskId, first.taskId);
  assert.notEqual((await pgTaskIdentityStore(a).ensure(jiraTaskReference(project+'X-1'),'12345')).taskId, first.taskId);
  await assert.rejects(() => pgTaskIdentityStore(b).ensure(ref,'54321'), /identity changed/);
  assert.equal((await pgTaskIdentityStore(a).ensure(ref)).externalId,'12345');
  await a.query('INSERT INTO jira_runs (jira_key,run,execution_id) VALUES ($1,$2,$3),($1,$4,$5)',[reference,run.run,run.executionId,nextRun.run,nextRun.executionId]);
  await recordStart(a,run,1,'intake',false);
  await recordOutcome(a,run,1,'succeeded','synthetic intake',false);
  await recordStart(a,nextRun,1,'intake',false);
  await recordOutcome(a,nextRun,1,'succeeded','synthetic reopened intake',false);
  const history1 = await readTimeline(a,run);
  const history2 = await readTimeline(b,nextRun);
  assert.equal(history1[0].taskId,first.taskId);
  assert.equal(history2[0].taskId,first.taskId);
  assert.equal(history1[0].workflowId,run.workflowId);
  assert.equal(history2[0].workflowId,nextRun.workflowId);
  const {pgJiraReconciliationStore} = await import('/app/dist/jira-reconciliation-store.js');
  const progress = await pgJiraReconciliationStore(m).trackerProgress(nextRun,'12345');
  assert.equal(progress.prior.length,1);
  assert.equal(progress.prior[0].run.workflowId,run.workflowId);
  assert.equal(progress.prior[0].evidence[0].step,'intake');


  // Actual independent PostgreSQL connections serialize source proposal identity.
  let creates=0, notices=0;
  const proposal={kind:'prerequisite',title:'Synthetic package prerequisite',summary:'Resolve fixture dependency'};
  const tracker={
    async searchSimilar(){ return []; },
    async createProposal(){ creates++; await new Promise(r=>setTimeout(r,100)); return {key:project+'-20'}; },
    async ensureProposalState(){return {status:'Awaiting Human',labels:['disengaged']};},
  };
  const process=(pool,identity)=>processAgentTaskProposals(identity,[proposal],{
    store:pgAgentTaskProposalStore(pool),jira:tracker,notifier:{async notify(){notices++;}},supervisor:'synthetic-supervisor',
  });
  await Promise.all([process(a,run),process(b,run)]);
  await process(b,nextRun);
  assert.equal(creates,1); assert.equal(notices,1);
  assert.equal((await pgAgentTaskProposalStore(b).list(nextRun))[0].createdTaskKey,project+'-20');

  // Ambiguous append remains reserved despite a second pool and temporarily
  // invisible remote marker. The reopened Run receives its own distinct marker.
  let posts=0, hide=false; const comments=[];
  const commentTracker={
    async listComments(){return hide?[]:comments;},
    async appendComment(_ref,body){posts++;comments.push({id:String(posts),...body});
      if(posts===1){hide=true;throw new Error('fixture lost response');}},
  };
  const sync=(pool,identity,evidence)=>syncTrackerStepComments({
    tracker:commentTracker,store:pgTrackerStepCommentStore(pool,first.taskId),run:identity,
    taskId:first.taskId,evidence,historyUrl:'https://example.invalid/history',verifyOwnership:async()=>true,
  });
  await assert.rejects(()=>sync(m,run,[{stepNumber:2,step:'triage',outcome:'succeeded'}]), /lost response/);
  await sync(m,run,[{stepNumber:2,step:'triage',outcome:'succeeded'}]);
  assert.equal(posts,1); hide=false;
  await sync(m,run,[{stepNumber:2,step:'triage',outcome:'succeeded'}]);
  await Promise.all([sync(m,nextRun,[{stepNumber:2,step:'triage',outcome:'succeeded'}]),
    sync(m,nextRun,[{stepNumber:2,step:'triage',outcome:'succeeded'}])]);
  assert.equal(posts,2);
  const {jiraRunStore}=await import('/app/dist/jira-runs.js');
  assert.equal(await jiraRunStore(a).reserveComment(run),true);
  assert.equal(await pgTrackerStepCommentStore(m,first.taskId).reserve(run,1),false,'legacy uncertain intake reservation cannot be bypassed');
  await jiraRunStore(a).releaseComment(run);
  assert.equal(await pgTrackerStepCommentStore(m,first.taskId).reserve(run,1),true);
  assert.equal(await jiraRunStore(a).reserveComment(run),false,'step projector shares the intake reservation');
  await pgTrackerStepCommentStore(m,first.taskId).release(run,1);
  assert.equal(await jiraRunStore(a).reserveComment(run),true);
  const {rows}=await a.query('SELECT run,step_number,delivered_at FROM task_tracker_step_comments WHERE task_id=$1 ORDER BY run',[first.taskId]);
  assert.equal(rows.length,2); assert.ok(rows.every(row=>row.delivered_at));

  // Preserve the final report using a separate reservation when a successful
  // POST loses its acknowledgement and Jira comment indexing is delayed.
  let finalPosts=0, finalHidden=false, issueStatus='In Progress'; const reports=[];
  const client=jiraPostMergeClient({baseUrl:'https://jira.example.invalid',authorization:'Basic synthetic',runField:'customfield_10001'},
    async (url,options={})=>{
      const path=new URL(url).pathname, method=options.method??'GET';
      if(path.endsWith('/comment')&&method==='GET') return Response.json({total:finalHidden?0:reports.length,comments:finalHidden?[]:reports});
      if(path.endsWith('/comment')&&method==='POST'){
        reports.push({id:'final',...JSON.parse(options.body)}); finalPosts++; finalHidden=true; throw new Error('final acknowledgement lost');
      }
      if(path.endsWith('/comment/final')&&method==='PUT')return Response.json({id:'final'});
      if(path.endsWith('/transitions')&&method==='GET')return Response.json({transitions:[{id:'done',to:{name:'Done'}}]});
      if(path.endsWith('/transitions')&&method==='POST'){issueStatus='Done';return new Response(null,{status:204});}
      return Response.json({key:reference,fields:{status:{name:issueStatus},customfield_10001:2}});
    });
  const close = pool=>client.closeRun({run:nextRun,outcome:'merged',summary:'synthetic final report',summaryUrl:'https://example.invalid/report',reportSha256:'a'.repeat(64),commentDelivery:pgTrackerStepCommentStore(pool,first.taskId)});
  await assert.rejects(()=>close(a), /response was received/);
  await assert.rejects(()=>close(b), /reserved Jira final report/);
  assert.equal(finalPosts,1); assert.equal(issueStatus,'In Progress'); finalHidden=false;
  assert.equal((await close(a)).commentId,'final');
  assert.equal(finalPosts,1); assert.equal(issueStatus,'Done');
  assert.match(JSON.stringify(reports[0].body),/synthetic final report/);
  console.log('TRACKER_PG_OK');
} finally {
  // Remove synthetic Project routing before later maintenance tests.
  await owner.query('DELETE FROM project_lifecycle WHERE project_key=$1',[project]);
  await Promise.all([a.end(),b.end(),m.end(),owner.end()]);
}
