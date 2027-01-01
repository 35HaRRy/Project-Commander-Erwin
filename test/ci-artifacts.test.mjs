import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const tool = resolve('scripts/ci-artifacts.mjs');
const run = (args, cwd, extra = {}) => spawnSync(process.execPath, [tool, ...args], { cwd, encoding: 'utf8', env: { ...process.env, GITHUB_SHA: '', ...extra } });
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'erwin-ci-artifact-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(spawnSync('git', ['init','-q'], {cwd:root}).status, 0);
  assert.equal(spawnSync('git', ['-c','user.name=CI Fixture','-c','user.email=fixture@example.test','commit','--allow-empty','-qm','fixture'], {cwd:root}).status, 0);
  mkdirSync(join(root, 'dist')); mkdirSync(join(root, 'dashboard','dist'), {recursive:true}); mkdirSync(join(root, 'artifact'));
  writeFileSync(join(root,'dist','worker.js'), 'compiled worker');
  writeFileSync(join(root,'dist','api.js'), 'compiled API');
  writeFileSync(join(root,'dist','workflows.js'), 'compiled workflows');
  writeFileSync(join(root,'dashboard','dist','index.html'), 'compiled dashboard');
  writeFileSync(join(root,'artifact','compiled.tar'), 'fixture archive');
  writeFileSync(join(root,'artifact','image.tar'), 'fixture image');
  return root;
}
const fixtureImage = 'sha256:' + 'a'.repeat(64);

test('verified build output rejects different checkout, tampering, missing and added files and image identity mismatch', (t) => {
  const root = fixture(t);
  assert.equal(run(['seal','artifact',fixtureImage],root).status, 0);
  assert.equal(run(['verify-archives','artifact'],root).status, 0);
  assert.equal(run(['verify-output','artifact'],root).status, 0);
  // No compiler exists in the fixture; CI build commands must consume the seal.
  assert.equal(run(['build','server'],root,{ERWIN_CI_BUILD_ARTIFACT:'artifact'}).status,0);
  assert.equal(run(['build','dashboard'],root,{ERWIN_CI_BUILD_ARTIFACT:'artifact'}).status,0);
  assert.equal(run(['verify-image','artifact',fixtureImage],root).status, 0);
  assert.notEqual(run(['verify-image','artifact','sha256:'+'b'.repeat(64)],root).status, 0);
  writeFileSync(join(root,'dist','worker.js'), 'changed output');
  assert.notEqual(run(['verify-output','artifact'],root).status, 0);
  assert.notEqual(run(['build','server'],root,{ERWIN_CI_BUILD_ARTIFACT:'artifact'}).status,0);
  writeFileSync(join(root,'dist','worker.js'), 'compiled worker');
  writeFileSync(join(root,'dist','unexpected.js'), 'unexpected');
  assert.notEqual(run(['verify-output','artifact'],root).status, 0);
  rmSync(join(root,'dist','unexpected.js'));
  rmSync(join(root,'dashboard','dist','index.html'));
  assert.notEqual(run(['verify-output','artifact'],root).status, 0);
  writeFileSync(join(root,'dashboard','dist','index.html'), 'compiled dashboard');
  writeFileSync(join(root,'artifact','image.tar'), 'changed archive');
  assert.notEqual(run(['verify-archives','artifact'],root).status, 0);
  assert.equal(run(['verify-output','artifact'],root).status, 0);
  assert.equal(spawnSync('git', ['-c','user.name=CI Fixture','-c','user.email=fixture@example.test','commit','--allow-empty','-qm','new input'], {cwd:root}).status, 0);
  assert.notEqual(run(['verify-output','artifact'],root).status, 0);
});

test('audit gate fails closed for high/critical, audit process failure, absent and invalid reports without exposing details', (t) => {
  const root = fixture(t);
  const audit = join(root,'audit.json');
  const testAudit = (status, vulnerabilities) => {
    writeFileSync(audit,JSON.stringify({metadata:{vulnerabilities}, vulnerabilities:{ fixture:{name:'synthetic-private-detail'} }}));
    return run(['audit',audit,String(status)],root);
  };
  const good = {info:0,low:0,moderate:2,high:0,critical:0,total:2};
  assert.equal(testAudit(0,good).status,0);
  for (const sev of ['high','critical']) {
    const result = testAudit(0,{...good,[sev]:1,total:3});
    assert.notEqual(result.status,0);
    assert.doesNotMatch(result.stderr+result.stdout,/synthetic-private-detail/);
  }
  assert.notEqual(testAudit(1,good).status,0);
  assert.notEqual(testAudit(0,{}).status,0);
  writeFileSync(audit,'not json');
  assert.notEqual(run(['audit',audit,'0'],root).status,0);
  rmSync(audit);
  assert.notEqual(run(['audit',audit,'0'],root).status,0);
});


test('sealing rejects a nested server build left by a pre-existing incremental typecheck directory', (t) => {
  const root = fixture(t);
  mkdirSync(join(root,'dist','dist'));
  for (const file of ['api.js','worker.js','workflows.js']) renameSync(join(root,'dist',file),join(root,'dist','dist',file));
  writeFileSync(join(root,'dist','.tsbuildinfo'),'incremental typecheck metadata');
  assert.notEqual(run(['seal','artifact',fixtureImage],root).status,0);
});
