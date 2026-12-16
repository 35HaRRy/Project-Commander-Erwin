import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';

const contentTypes: Record<string, string> = {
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

function defaultRoot(): string {
  return resolve(__dirname, '../dashboard/dist');
}

function safePath(root: string, requestPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const file = resolve(root, decoded.replace(/^\/+/, ''));
  return file === root || file.startsWith(root + sep) ? file : null;
}

async function sendFile(reply: FastifyReply, file: string) {
  return reply
    .header('content-type', contentTypes[extname(file).toLowerCase()] ?? 'application/octet-stream')
    .send(createReadStream(file));
}

export async function registerDashboardStatic(app: FastifyInstance, options?: { root?: string }): Promise<void> {
  const root = resolve(options?.root ?? defaultRoot());
  const index = resolve(root, 'index.html');

  const serve = async (requestPath: string, reply: FastifyReply) => {
    const file = safePath(root, requestPath);
    if (!file) return reply.code(404).send({ message: 'Dashboard file not found' });
    const indexExists = await stat(index).then((entry) => entry.isFile()).catch(() => false);
    if (!indexExists) {
      return reply.code(503).type('text/plain; charset=utf-8').send(
        'The dashboard production build is missing. Run npm run build:dashboard, or use npm run dev:dashboard for the Vite dev server.',
      );
    }
    const fileInfo = await stat(file).catch(() => null);
    if (fileInfo?.isFile()) {
      if (file.includes(`${sep}assets${sep}`)) reply.header('cache-control', 'public, max-age=31536000, immutable');
      return sendFile(reply, file);
    }
    if (extname(file)) return reply.code(404).send({ message: 'Dashboard file not found' });
    reply.header('cache-control', 'no-cache');
    return sendFile(reply, index);
  };

  app.get('/dashboard', async (_request, reply) => serve('', reply));
  app.get<{ Params: { '*': string } }>('/dashboard/*', async (request, reply) => serve(request.params['*'] ?? '', reply));
}
