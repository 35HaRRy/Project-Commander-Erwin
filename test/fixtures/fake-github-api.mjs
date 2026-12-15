import { createServer } from 'node:http';

const server = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://github.fixture');
  const pullMatch = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/.exec(url.pathname);
  const reviewsMatch = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/reviews$/.exec(url.pathname);
  response.setHeader('content-type', 'application/json');
  if (pullMatch) {
    const [, owner, repo, number] = pullMatch;
    response.end(JSON.stringify({
      html_url: `https://github.com/${owner}/${repo}/pull/${number}`,
      number: Number(number),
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
