import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {randomInt} from 'node:crypto';
import {test} from 'node:test';
test('real PostgreSQL serializes offline registration, reservations and synthetic recovery across connections',()=>{
  const id=randomInt(100000,999999);
  const code=`
    import assert from 'node:assert/strict';
    import {createRequire} from 'node:module';
    const require=createRequire(import.meta.url);const {Pool}=require('pg');
    const {pgTestLabLifecycleStore}=require('./dist/test-lab-lifecycle-store.js');
    const a=new Pool({connectionString:'postgresql://control_writer:local-control-writer@postgres:5432/erwin'});const b=new Pool({connectionString:'postgresql://control_writer:local-control-writer@postgres:5432/erwin'});
    const project='LAB${id}', env='vm-${id}', binding={projectKey:project,environmentId:env,registrationVersion:1,profile:'backup-alert-readiness-v1',commit:'a'.repeat(40),issue:237,pr:240};
    const actor='fixture-admin', s=pgTestLabLifecycleStore(a), t=pgTestLabLifecycleStore(b);
    try{
      await s.configure(binding,true,0,actor);
      await assert.rejects(()=>t.configure({...binding,projectKey:'OTHER${id}',registrationVersion:2},true,1,actor));
      const concurrent=await Promise.allSettled([s.request(binding,'a-${id}','fixture-op'),t.request(binding,'b-${id}','fixture-op')]);
      assert.equal(concurrent.filter(x=>x.status==='fulfilled').length,1);const r=concurrent.find(x=>x.status==='fulfilled').value;
      await assert.rejects(()=>t.configure({...binding,registrationVersion:2},true,1,actor));
      const approve={type:'approve',revision:1,actor,binding,eligible:true};const decisions=await Promise.allSettled([s.change(project,r.runId,approve),t.change(project,r.runId,approve)]);assert.equal(decisions.filter(x=>x.status==='fulfilled').length,1);
      await assert.rejects(()=>s.change('OTHER${id}',r.runId,{type:'stop',revision:2,actor}));
      const admitted=await t.change(project,r.runId,{type:'admit',revision:2,actor:'synthetic-fixture',binding,eligible:true});assert.equal(admitted.status,'admitted');
      const uncertain=await s.change(project,r.runId,{type:'uncertain',revision:3,actor:'synthetic-fixture'});assert.equal(uncertain.status,'uncertain');
      const recovered=pgTestLabLifecycleStore(b);assert.equal((await recovered.list(project)).requests[0].status,'uncertain');
      await assert.rejects(()=>recovered.request(binding,'c-${id}','fixture-op'));
      const stop=await recovered.change(project,r.runId,{type:'stop',revision:4,actor:'fixture-op'});assert.equal(stop.status,'stop-requested');
      const settled=await recovered.change(project,r.runId,{type:'settle',revision:5,actor:'synthetic-fixture',result:'failed',cleanup:'stopped'});assert.equal(settled.status,'failed');
      await recovered.configure({...binding,registrationVersion:2},false,1,actor);await assert.rejects(()=>recovered.request(binding,'d-${id}','fixture-op'));
      const audit=await a.query('SELECT revision,event_type,status FROM test_lab_lifecycle_events WHERE run_id=$1 ORDER BY event_id',[r.runId]);assert.deepEqual(audit.rows.map(x=>x.revision),[1,2,3,4,5,6]);
      await assert.rejects(()=>a.query('DELETE FROM test_lab_lifecycle_events WHERE run_id=$1',[r.runId]));
      assert.equal((await recovered.list('OTHER${id}')).requests.length,0);
      const nextBinding={...binding,registrationVersion:3};await recovered.configure(nextBinding,true,2,actor);
      const queued=await recovered.request(nextBinding,'revoked-${id}','fixture-op');await recovered.configure({...nextBinding,registrationVersion:4},false,3,actor);
      await assert.rejects(()=>recovered.change(project,queued.runId,{type:'approve',revision:1,actor,binding:nextBinding,eligible:true}));
      const cancelled=await recovered.change(project,queued.runId,{type:'stop',revision:1,actor:'fixture-op'});assert.equal(cancelled.status,'cancelled');
      assert.deepEqual(await recovered.change(project,queued.runId,{type:'stop',revision:1,actor:'fixture-op'}),cancelled);
      // Older active request remains visible even after 1001 newer terminal rows.
      const recent={...nextBinding,registrationVersion:5};await recovered.configure(recent,true,4,actor);
      const old=await recovered.request(recent,'older-'+${id},'fixture-op');
      await a.query("INSERT INTO test_lab_run_requests(run_id,environment_id,project_key,binding,revision,status,cleanup,created_at,updated_at) SELECT $1||g,$2,$3,$4,2,'cancelled','not-started',now()+interval '1 day',now()+interval '1 day' FROM generate_series(1,1001) g",['hist-'+${id}+'-',env,project,JSON.stringify(recent)]);
      const history=await recovered.list(project);
      assert.equal(history.requests.filter(q=>q.status==='cancelled'||q.status==='failed'||q.status==='passed').length,1000);
      assert.equal(history.requests.filter(q=>q.runId===old.runId&&q.status==='requested').length,1);
      assert.equal(history.requests.length,1001);
      assert.equal((await recovered.change(project,old.runId,{type:'stop',revision:1,actor:'fixture-op'})).status,'cancelled');
      console.log('offline-lifecycle-passed');
    }finally{await Promise.all([a.end(),b.end()]);}
  `;
  const out=execFileSync('docker',['compose','exec','-T','worker','node','--input-type=module','-'],{input:code,encoding:'utf8',timeout:60000});assert.match(out,/offline-lifecycle-passed/);
});
