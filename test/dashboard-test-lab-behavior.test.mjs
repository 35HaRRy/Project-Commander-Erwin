import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerDashboardStatic } from '../dist/dashboard-static.js';
import { launchChromePage, untilBrowser } from './helpers/chrome-cdp.mjs';

test('Test Lab read-only view fits mobile, filters and clears protected data on denial',async t=>{
  const app=Fastify();
  let denied=false,empty=false;
  const calls=[];
  const now=new Date().toISOString();
  app.get('/api/auth/session',async()=>({kind:'user',sessionId:'fixture',csrfToken:'fixture-csrf',user:{userId:'fixture-user',email:'viewer@example.test',displayName:'Viewer',globalRole:null,projectRoles:{ALPHA:'viewer'}}}));
  app.get('/api/dashboard/test-lab',async(req,reply)=>{
    calls.push(req.query);
    if(denied)return reply.code(403).send({message:'denied'});
    return {generatedAt:now,staleThresholdMs:300000,projects:['ALPHA'],
      environments:empty?[]:[{projectKey:'ALPHA',environmentId:'vm-alpha',observedAt:now,runtime:'rootless-verified',freeMemoryBytes:3221225472,freeDiskBytes:8589934592,availability:'available'},{projectKey:'ALPHA',environmentId:'old-vm',observedAt:'2025-01-01T00:00:00.000Z',runtime:'rootless-verified',freeMemoryBytes:3221225472,freeDiskBytes:8589934592,availability:'stale'}],
      profiles:empty?[]:[{profile:'backup-alert-readiness-v1',version:1,projects:['ALPHA'],network:'offline',minimumMemoryBytes:2147483648,minimumDiskBytes:536870912,readyTimeoutSeconds:180}],
      runs:empty||req.query.status==='failed'?[]:[{runId:'pilot-history',environmentId:'missing-vm',environmentStatus:'unregistered',profile:'backup-alert-readiness-v1',projectKey:'ALPHA',issue:237,pr:240,commit:'e'.repeat(40),result:'passed',reason:'readiness-verified',cleanup:'stopped',elapsedMs:43581,recordedAt:now,model:'unknown',externalDelivery:'not-tested',evidenceHref:'/api/dashboard/test-lab/projects/ALPHA/environments/missing-vm/runs/pilot-history/evidence'}]};
  });
  await registerDashboardStatic(app);
  await app.listen({host:'127.0.0.1',port:0});t.after(()=>app.close());
  const page=await launchChromePage();t.after(()=>page.close());
  await page.setViewport(390,844);
  await page.navigate('http://127.0.0.1:'+app.server.address().port+'/dashboard/test-lab');
  await untilBrowser(page,'document.body.innerText.includes("pilot-history")','Test Lab run history');
  assert.ok(await page.evaluate('document.body.innerText.includes("Unregistered")'));
  assert.ok(await page.evaluate('document.body.innerText.includes("Stale")'));
  assert.ok(await page.evaluate('document.body.innerText.includes("Unknown")'));
  assert.equal(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'),true);
  assert.equal(await page.evaluate('document.querySelector(\'a[href="/dashboard/test-lab"]\')?.getAttribute("aria-current")'),'page');
  await page.evaluate("(()=>{const s=document.querySelector('#test-lab-status');s.value='failed';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await untilBrowser(page,'document.body.innerText.includes("No matching run evidence")','filtered empty');
  assert.equal(calls.at(-1).status,'failed');
  await page.evaluate("(()=>{const s=document.querySelector('#test-lab-status');s.value='';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
  await untilBrowser(page,'document.body.innerText.includes("pilot-history")','history restored');
  denied=true;
  await page.evaluate("Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='Refresh').click()");
  await untilBrowser(page,'document.body.innerText.includes("Test Lab data unavailable")','auth denial');
  assert.equal(await page.evaluate('document.body.innerText.includes("pilot-history")'),false);
  denied=false;empty=true;
  await page.evaluate("Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()==='Refresh').click()");
  await untilBrowser(page,'document.body.innerText.includes("No registered environments")','empty registry');
});
