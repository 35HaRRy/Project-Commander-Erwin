import { spawnSync } from 'node:child_process';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';

const contentTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

export function buildFixtureDashboard(outDir) {
  const targetDir = resolve(outDir);
  const viteBin = resolve('node_modules/.bin/vite');
  const result = spawnSync(viteBin, ['build', '--outDir', targetDir, '--emptyOutDir'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PC_ERWIN_ENABLE_DASHBOARD_FIXTURES: 'true',
    },
  });
  if (result.status !== 0) {
    throw new Error(`Fixture dashboard build failed: ${result.stderr || result.stdout}`);
  }
  return targetDir;
}

export async function startFixtureDashboardServer(rootDir) {
  const root = resolve(rootDir);
  const index = resolve(root, 'index.html');
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname === '/api/auth/me') {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ message: 'Not found' }));
      return;
    }
    const relative = pathname.replace(/^\/dashboard\/?/, '');
    const candidate = resolve(root, relative);
    const inRoot = candidate === root || candidate.startsWith(root + sep);
    let filePath = index;
    if (inRoot && relative && existsSync(candidate) && statSync(candidate).isFile()) {
      filePath = candidate;
    } else if (extname(relative)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, {
      'content-type': contentTypes[extname(filePath).toLowerCase()] ?? 'application/octet-stream',
    });
    createReadStream(filePath).pipe(res);
  });

  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', resolvePromise);
  });
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}/dashboard/`;
  return {
    url,
    close: () => new Promise((resolvePromise, rejectPromise) => {
      server.close((error) => (error ? rejectPromise(error) : resolvePromise()));
    }),
  };
}
