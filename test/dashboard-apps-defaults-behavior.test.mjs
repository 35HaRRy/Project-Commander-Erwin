import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerDashboardStatic } from '../dist/dashboard-static.js';
import { resolveAppsPolicy } from '../dist/apps-defaults.js';
import { launchChromePage, untilBrowser } from './helpers/chrome-cdp.mjs';

test('Apps defaults shows inherited sources, scoped previews and explicit confirmation on mobile', async t => {
  const app = Fastify();
  let current = {};
  let revision = null;
  const calls = [];
  const global = {projectWip:2};
  app.get('/api/auth/session', async () => ({kind:'user',sessionId:'fixture',csrfToken:'fixture-csrf',
    user:{userId:'fixture-user',email:'admin@example.test',displayName:'Admin',globalRole:null,projectRoles:{ALPHA:'admin'}}}));
  app.get('/api/dashboard/apps-defaults/projects/ALPHA',async()=>({
    scopeKey:'ALPHA',revision,globalRevision:'1',policy:current,effective:resolveAppsPolicy(global,current),history:[],
  }));
  app.post('/api/dashboard/apps-defaults/projects/ALPHA/preview',async request=>{
    calls.push({kind:'preview',body:request.body,csrf:request.headers['x-csrf-token']});
    return {revision:'b'.repeat(64),impacts:[{scopeKey:'ALPHA',before:resolveAppsPolicy(global,current),
      after:resolveAppsPolicy(global,request.body.policy)}]};
  });
  app.put('/api/dashboard/apps-defaults/projects/ALPHA',async request=>{
    calls.push({kind:'apply',body:request.body,csrf:request.headers['x-csrf-token']});
    current=request.body.policy;revision='2';
    return {recorded:true};
  });
  await registerDashboardStatic(app);
  await app.listen({host:'127.0.0.1',port:0});
  t.after(()=>app.close());
  const page=await launchChromePage();t.after(()=>page.close());
  await page.setViewport(390,844);
  await page.navigate('http://127.0.0.1:'+app.server.address().port+'/dashboard/settings/apps');
  const button = label => `Array.from(document.querySelectorAll('button')).find(b=>b.textContent.trim()===${JSON.stringify(label)})`;
  await untilBrowser(page, button('Load current settings')+'?.disabled===false','scoped Apps settings controls');
  assert.equal(await page.evaluate("document.querySelector('#apps-project').value"),'ALPHA');
  await page.evaluate(button('Load current settings')+'.click()');
  await untilBrowser(page,'document.body.innerText.includes("2 (global)")','inherited WIP source');
  await page.evaluate(`const input=document.querySelector('#apps-projectWip');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'1');input.dispatchEvent(new Event('input',{bubbles:true}));`);
  await page.evaluate(button('Preview impact')+'.click()');
  await untilBrowser(page, 'document.body.innerText.includes("Review impact before applying")','confirmation preview');
  assert.equal(await page.evaluate(button('Apply confirmed version')+'.disabled'),true);
  assert.equal(calls.length,1);
  assert.equal(calls[0].body.policy.projectWip,1);
  assert.equal(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'),true);
  await page.evaluate("document.querySelector('input[type=checkbox]').click()");
  await untilBrowser(page,button('Apply confirmed version')+'.disabled===false','explicit confirmation');
  await page.evaluate(button('Apply confirmed version')+'.click()');
  await untilBrowser(page,'document.body.innerText.includes("New policy version recorded")','confirmed apply');
  assert.equal(calls.length,2);
  assert.deepEqual(calls[1],{kind:'apply',body:{policy:{projectWip:1},revision:'b'.repeat(64),confirmed:true},csrf:'fixture-csrf'});
});
