import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';

async function fixtureDist() {
  const root = await mkdtemp(join(tmpdir(), 'dashboard-static-'));
  await mkdir(join(root, 'assets'), { recursive: true });
  await writeFile(join(root, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>');
  await writeFile(join(root, 'assets', 'index.js'), 'console.log("dashboard");');
  return root;
}

test('static dashboard serves the shell, deep links and assets without traversal', async () => {
  const root = await fixtureDist();
  try {
    const { registerDashboardStatic } = await import('../dist/dashboard-static.js');
    const app = Fastify();
    await registerDashboardStatic(app, { root });

    const shell = await app.inject({ method: 'GET', url: '/dashboard/' });
    assert.equal(shell.statusCode, 200);
    assert.match(shell.headers['content-type'], /text\/html/);
    assert.match(shell.body, /id="root"/);

    const deep = await app.inject({ method: 'GET', url: '/dashboard/tasks/BETA-42/2' });
    assert.equal(deep.statusCode, 200);
    assert.match(deep.body, /id="root"/);

    const asset = await app.inject({ method: 'GET', url: '/dashboard/assets/index.js' });
    assert.equal(asset.statusCode, 200);
    assert.match(asset.headers['content-type'], /javascript/);
    assert.equal(asset.body, 'console.log("dashboard");');

    const traversal = await app.inject({ method: 'GET', url: '/dashboard/%2e%2e/%2e%2e/package.json' });
    assert.equal(traversal.statusCode, 404);
    assert.doesNotMatch(traversal.body, /project-commander-erwin/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('static dashboard explains when the production build is missing', async () => {
  const { registerDashboardStatic } = await import('../dist/dashboard-static.js');
  const app = Fastify();
  await registerDashboardStatic(app, { root: join(tmpdir(), 'missing-dashboard-dist') });
  const response = await app.inject({ method: 'GET', url: '/dashboard/' });
  assert.equal(response.statusCode, 503);
  assert.match(response.body, /npm run build:dashboard/);
});

test('production dashboard build uses dashboard-relative asset URLs that resolve', async () => {
  const { registerDashboardStatic } = await import('../dist/dashboard-static.js');
  const app = Fastify();
  await registerDashboardStatic(app);
  const shell = await app.inject({ method: 'GET', url: '/dashboard/' });
  assert.equal(shell.statusCode, 200);
  const assetPaths = [...shell.body.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)].map((match) => match[1]);
  assert.ok(assetPaths.length >= 2, 'expected the production shell to reference JavaScript and CSS assets');
  for (const assetPath of assetPaths) {
    assert.match(assetPath, /^\/dashboard\//);
    const asset = await app.inject({ method: 'GET', url: assetPath });
    assert.equal(asset.statusCode, 200, `${assetPath} should be served by the dashboard static route`);
  }
});
