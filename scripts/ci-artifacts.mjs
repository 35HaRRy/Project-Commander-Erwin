// Same-run CI build contract. No credential material or provider responses in logs.
import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readFileSync, readdirSync, readSync, writeFileSync } from 'node:fs';
import { resolve, join, relative, sep } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const roots = ['dist', 'dashboard/dist'];
const archives = ['compiled.tar', 'image.tar'];
const fail = message => { throw new Error(message); };
const digest = path => {
  const stat = lstatSync(path);
  assert.ok(stat.isFile() && !stat.isSymbolicLink(), 'artifact must be a regular file');
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (let bytes; (bytes = readSync(fd, buffer, 0, buffer.length, null)) > 0;) hash.update(buffer.subarray(0, bytes));
  } finally { closeSync(fd); }
  return hash.digest('hex');
};
function checkout() {
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  assert.match(sha, /^[0-9a-f]{40}$/);
  if (process.env.GITHUB_SHA) assert.equal(sha, process.env.GITHUB_SHA, 'checkout does not match workflow commit');
  return sha;
}
function outputInventory() {
  const files = {};
  const walk = dir => {
    const stat = lstatSync(dir);
    assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), 'invalid compiled directory');
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const child = lstatSync(path);
      if (child.isDirectory() && !child.isSymbolicLink()) walk(path);
      else files[relative(process.cwd(), path).split(sep).join('/')] = digest(path);
    }
  };
  for (const root of roots) {
    walk(resolve(root));
    assert.ok(Object.keys(files).some(path => path.startsWith(root + '/')), 'empty compiled directory');
  }
  for (const required of ['dist/api.js', 'dist/worker.js', 'dist/workflows.js', 'dashboard/dist/index.html']) {
    assert.ok(Object.hasOwn(files, required), 'compiled runtime entrypoint missing');
  }
  return files;
}
const archiveHashes = dir => Object.fromEntries(archives.map(name => [name, digest(join(dir, name))]));
const imageId = id => { assert.match(id, /^sha256:[0-9a-f]{64}$/); return id; };
function load(dir) {
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.version, 1);
  assert.equal(manifest.commit, checkout(), 'artifact came from a different commit');
  imageId(manifest.imageId);
  return manifest;
}
function verifyOutput(dir) {
  const manifest = load(dir);
  assert.deepEqual(outputInventory(), manifest.outputs, 'compiled files differ from sealed build');
}
function verifyAudit(file, exitCode) {
  // npm audit is a live dependency advisory query. A failed query cannot become a pass.
  if (exitCode !== '0') fail('dependency audit command failed or exceeded the severity threshold');
  const report = JSON.parse(readFileSync(file, 'utf8'));
  const counts = report?.metadata?.vulnerabilities;
  if (report.error || !counts || !['info','low','moderate','high','critical','total'].every(k => Number.isSafeInteger(counts[k]) && counts[k] >= 0)
    || counts.total !== counts.info+counts.low+counts.moderate+counts.high+counts.critical) fail('dependency audit report is incomplete');
  if (counts.high || counts.critical) fail('dependency audit reported high or critical findings');
  console.log(`dependency audit passed: high=${counts.high}, critical=${counts.critical}`);
}
const [command, input, value] = process.argv.slice(2);
try {
  switch (command) {
    case 'seal': {
      const dir = resolve(input);
      writeFileSync(join(dir,'manifest.json'), JSON.stringify({ version: 1, commit: checkout(), imageId: imageId(value), archives: archiveHashes(dir), outputs: outputInventory() }, null, 2)+'\n', {flag:'wx'});
      break;
    }
    case 'verify-archives': assert.deepEqual(archiveHashes(resolve(input)), load(resolve(input)).archives, 'archive checksum mismatch'); break;
    case 'verify-output': verifyOutput(resolve(input)); break;
    case 'verify-image': assert.equal(imageId(value), load(resolve(input)).imageId, 'loaded image differs from sealed build'); break;
    case 'audit': verifyAudit(input, value); break;
    case 'build': {
      assert.ok(['server','dashboard'].includes(input), 'unknown build target');
      const artifact = process.env.ERWIN_CI_BUILD_ARTIFACT;
      if (artifact) {
        verifyOutput(resolve(artifact));
        console.log(`reusing verified ${input} CI build for ${checkout()}`);
      } else {
        const args = input === 'server' ? ['node_modules/typescript/bin/tsc'] : ['node_modules/vite/bin/vite.js', 'build'];
        const child = spawnSync(process.execPath, args, {stdio:'inherit'});
        if (child.status !== 0) process.exitCode = child.status ?? 1;
      }
      break;
    }
    default: fail('unknown CI artifact command');
  }
} catch {
  // Never print full reports, secret values or artifact content on rejection.
  console.error(`CI ${command ?? 'artifact'} guard rejected the input`);
  process.exitCode = 1;
}
