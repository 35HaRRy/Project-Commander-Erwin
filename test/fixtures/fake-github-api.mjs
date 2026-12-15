import { createServer } from 'node:http';

const pullBodies = new Map();
const pullFiles = new Map();

function readBody(request) {
  return new Promise((resolvePromise, reject) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
      if (body.length > 100_000) request.destroy();
    });
    request.on('end', () => resolvePromise(body));
    request.on('error', reject);
  });
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', 'http://github.fixture');
  const fixtureBodyMatch = /^\/fixture\/pulls\/(\d+)\/body$/.exec(url.pathname);
  const fixtureFilesMatch = /^\/fixture\/pulls\/(\d+)\/files$/.exec(url.pathname);
  const pullMatch = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/.exec(url.pathname);
  const reviewsMatch = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/reviews$/.exec(url.pathname);
  const contentsMatch = /^\/repos\/([^/]+)\/([^/]+)\/contents\/(.+)$/.exec(url.pathname);
  response.setHeader('content-type', 'application/json');
  if (request.method === 'POST' && fixtureBodyMatch) {
    const payload = JSON.parse(await readBody(request) || '{}');
    if (typeof payload.body !== 'string') {
      response.statusCode = 400;
      response.end(JSON.stringify({ message: 'body must be a string' }));
      return;
    }
    pullBodies.set(Number(fixtureBodyMatch[1]), payload.body);
    response.statusCode = 204;
    response.end();
    return;
  }
  if (request.method === 'POST' && fixtureFilesMatch) {
    const payload = JSON.parse(await readBody(request) || '{}');
    if (typeof payload.path !== 'string' || typeof payload.content !== 'string') {
      response.statusCode = 400;
      response.end(JSON.stringify({ message: 'path and content must be strings' }));
      return;
    }
    pullFiles.set(`${fixtureFilesMatch[1]}:${payload.path}`, payload.content);
    response.statusCode = 204;
    response.end();
    return;
  }
  if (contentsMatch) {
    const [, owner, repo, encodedPath] = contentsMatch;
    const path = decodeURIComponent(encodedPath);
    const pullNumber = /fixture-head-(\d+)/.exec(url.searchParams.get('ref') ?? '')?.[1] ?? '';
    const content = pullFiles.get(`${pullNumber}:${path}`);
    if (!content) {
      response.statusCode = 404;
      response.end(JSON.stringify({ message: 'not found' }));
      return;
    }
    response.end(JSON.stringify({
      type: 'file',
      encoding: 'base64',
      path,
      content: Buffer.from(content, 'utf8').toString('base64'),
      html_url: `https://github.com/${owner}/${repo}/blob/fixture-head-${pullNumber}/${path}`,
    }));
    return;
  }
  if (pullMatch) {
    const [, owner, repo, number] = pullMatch;
    response.end(JSON.stringify({
      html_url: `https://github.com/${owner}/${repo}/pull/${number}`,
      number: Number(number),
      body: pullBodies.get(Number(number)) ?? '',
      user: { login: 'change-author' },
      head: { sha: `fixture-head-${number}` },
    }));
    return;
  }
  if (reviewsMatch) {
    const [, owner, repo, number] = reviewsMatch;
    response.end(JSON.stringify([
      {
        id: 900000 + Number(number),
        state: 'APPROVED',
        commit_id: `fixture-head-${number}`,
        submitted_at: '2026-12-15T12:00:00.000Z',
        user: { login: 'erwin-owner', type: 'User' },
        html_url: `https://github.com/${owner}/${repo}/pull/${number}#pullrequestreview-900000${number}`,
      },
    ]));
    return;
  }
  response.statusCode = 404;
  response.end(JSON.stringify({ message: 'not found' }));
});

server.listen(3000, '0.0.0.0');
