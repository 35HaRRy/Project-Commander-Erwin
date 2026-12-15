import { createServer } from 'node:http';

const pullBodies = new Map();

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
  const pullMatch = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/.exec(url.pathname);
  const reviewsMatch = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/reviews$/.exec(url.pathname);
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
