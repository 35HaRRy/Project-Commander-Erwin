import { createServer } from 'node:http';

const deliveries = [];
const modals = [];
const feedback = [];

createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.method === 'GET') {
    res.end(JSON.stringify({ deliveries, modals, feedback }));
    return;
  }
  let rawBody = '';
  for await (const chunk of req) rawBody += chunk;
  const body = JSON.parse(rawBody);

  if (req.url?.startsWith('/actions/')) {
    feedback.push(body);
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.headers.authorization !== 'Bearer synthetic-bot') {
    res.writeHead(401).end(JSON.stringify({ ok: false }));
    return;
  }
  switch (req.url) {
    case '/conversations.open':
      res.end(JSON.stringify({ ok: body.users === 'U123456', channel: { id: 'D123456' } }));
      break;
    case '/chat.postMessage':
      if (body.text === 'fixture definite stuck-work rejection') {
        res.end(JSON.stringify({ ok: false, error: 'invalid_blocks' }));
        break;
      }
      deliveries.push(body);
      if (body.text === 'fixture uncertain stuck-work response') { res.destroy(); break; }
      if (deliveries.length === 1) res.destroy();
      else res.end(JSON.stringify({ ok: true }));
      break;
    case '/views.open':
      modals.push(body);
      res.end(JSON.stringify({ ok: true }));
      break;
    default:
      res.writeHead(404).end(JSON.stringify({ ok: false }));
  }
}).listen(3107, '0.0.0.0');
