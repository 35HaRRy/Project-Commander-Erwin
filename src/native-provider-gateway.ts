import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import { chmod, lstat } from 'node:fs/promises';

// Closed endpoint registry. Operators select a name, never a URL, address,
// arbitrary port, route, header or upstream credential. No account flow here.
const endpoints = Object.freeze({
  'anthropic-messages': Object.freeze({ provider: 'claude-code', host: 'api.anthropic.com', route: '/v1/messages', basePath: '', version: '2023-06-01' } as const),
  'openai-responses': Object.freeze({ provider: 'codex', host: 'api.openai.com', route: '/v1/responses', basePath: '/v1', version: undefined } as const),
} as const);
export type NativeProviderEndpoint = keyof typeof endpoints;
type Endpoint = typeof endpoints[NativeProviderEndpoint];
export function nativeProviderEndpoint(name: unknown, provider?: string): Endpoint {
  if (typeof name !== 'string' || !Object.hasOwn(endpoints, name)) throw new Error('native-provider-endpoint-denied');
  const endpoint = endpoints[name as NativeProviderEndpoint];
  if (provider !== undefined && endpoint.provider !== provider) throw new Error('native-provider-endpoint-denied');
  return endpoint;
}
const maxBody = 1024 * 1024;
const maxResponse = 2 * 1024 * 1024;
const timeout = 30_000;

/** Deliberately IPv4 only. Reject private, loopback, link-local, carrier NAT,
 * benchmarking, documentation, multicast, reserved and special-use ranges. */
export function nativeProviderPublicIpv4(address: string): boolean {
  if (isIP(address) !== 4) return false;
  const [a,b,c] = address.split('.').map(Number);
  return a > 0 && a < 224 && a !== 10 && a !== 127 && !(a === 100 && b >= 64 && b <= 127)
    && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31)
    && !(a === 192 && (b === 0 || b === 168 || (b === 88 && c === 99)))
    && !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    && !(a === 203 && b === 0 && c === 113);
}
interface ExchangeResult { status: number; contentType: string; body: Buffer }
export type NativeProviderFixtureExchange = (endpoint: Endpoint, body: Buffer, signal: AbortSignal) => Promise<ExchangeResult>;

/** Uses a literal validated address, but verifies TLS against the exact named
 * endpoint. No redirects, proxy env, inherited cookies or credential headers. */
async function exchange(endpoint: Endpoint, body: Buffer, signal: AbortSignal): Promise<ExchangeResult> {
  const records = await lookup(endpoint.host, { family: 4, all: true });
  if (signal.aborted || !records.length || records.some(record => !nativeProviderPublicIpv4(record.address))) throw new Error('native-provider-endpoint-denied');
  return await new Promise((resolve, reject) => {
    const request = httpsRequest({ hostname: records[0].address, port: 443, servername: endpoint.host,
      checkServerIdentity: (_hostname, certificate) => checkServerIdentity(endpoint.host, certificate), rejectUnauthorized: true,
      method: 'POST', path: endpoint.route, agent: false, signal, timeout, headers: {
        host: endpoint.host, 'content-type': 'application/json', 'content-length': body.length, accept: 'application/json',
        ...(endpoint.version ? {'anthropic-version': endpoint.version} : {}),
      } }, response => {
      const status = response.statusCode ?? 502, type = response.headers['content-type'] ?? '';
      if (status >= 300 && status < 400 || !/^application\/json(?:\s*;|$)/i.test(type)) { response.destroy(); reject(new Error('native-provider-response-denied')); return; }
      let size = 0; const chunks: Buffer[] = [];
      response.on('data', (data: Buffer) => { size += data.length; if (size > maxResponse) response.destroy(new Error('native-provider-response-limit')); else chunks.push(data); });
      response.on('error', reject);
      response.on('end', () => resolve({status, contentType:'application/json',body:Buffer.concat(chunks)}));
    });
    request.on('timeout', () => request.destroy(new Error('native-provider-timeout')));
    request.on('error', reject);
    request.end(body);
  });
}
function reject(response: ServerResponse, status = 403): void {
  if (!response.headersSent) response.writeHead(status, {'content-type':'application/json','cache-control':'no-store','connection':'close'});
  response.end('{"error":"native-provider-request-denied"}');
}
function validRequest(request: IncomingMessage, endpoint: Endpoint): boolean {
  return request.method === 'POST' && request.url === endpoint.route && request.headers.host === 'erwin-provider-gateway'
    && /^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')
    && !Object.keys(request.headers).some(key => /^(?:authorization|proxy-authorization|cookie|x-api-key|x-auth-token|x-forwarded-.*|forwarded|expect|upgrade)$/i.test(key))
    && /^[1-9]\d{0,6}$/.test(request.headers['content-length'] ?? '') && Number(request.headers['content-length']) <= maxBody
    && request.headers['transfer-encoding'] === undefined;
}
export interface NativeProviderGateway { openPrompt(model: string | undefined, admittedTokens: number): () => void; close(): Promise<void> }
/** One private socket per runtime; closed outside the admitted prompt, with
 * no listener on worker TCP interfaces. Test exchange is in-memory only. */
export async function startNativeProviderGateway(socketPath: string, name: NativeProviderEndpoint, provider: string, approvedModel: string, fixture?: NativeProviderFixtureExchange): Promise<NativeProviderGateway> {
  if (fixture && (!process.env.NODE_TEST_CONTEXT || process.env.ERWIN_DEPLOYMENT_MODE?.trim().toLowerCase() === 'production')) throw new Error('native-provider-endpoint-denied');
  const endpoint = nativeProviderEndpoint(name, provider);
  if (await lstat(socketPath).then(() => true, () => false)) throw new Error('native-provider-endpoint-denied');
  let gate: AbortController | undefined, active: AbortController | undefined, consumed = false, tokenCeiling = 0;
  const server = createServer({ maxHeaderSize: 4096, requestTimeout: timeout, headersTimeout: 5000 }, (request,response) => {
    if (!gate || gate.signal.aborted || active || consumed || !validRequest(request, endpoint)) {
      // For a bounded, declared body allow the rejection response to flush;
      // destroying a socket while the peer writes the body can reset it.
      const length=request.headers['content-length'];
      if (request.headers['transfer-encoding']===undefined && typeof length==='string' && /^\d{1,7}$/.test(length) && Number(length)<=maxBody) {
        // Defer the denial until the bounded body ends: an early Connection: close
        // can reset a peer still finishing its write to the Unix socket.
        request.once('end',()=>reject(response));
        request.once('error',()=>response.destroy());
        request.resume();
      } else { response.once('finish',()=>request.destroy()); reject(response); }
      return;
    }
    const admitted = gate; const ceiling = tokenCeiling; active = admitted; consumed = true;
    const clear = () => { if (active===admitted) active=undefined; };
    const chunks: Buffer[] = []; let size = 0;
    const abort = () => { request.destroy(); response.destroy(); };
    admitted.signal.addEventListener('abort',abort,{once:true});
    request.on('data', (chunk: Buffer) => { size += chunk.length; if (size > maxBody) request.destroy(); else chunks.push(chunk); });
    request.on('error', () => { clear(); admitted.signal.removeEventListener('abort',abort); });
    request.on('end', () => { void (async () => {
      try {
        const body = Buffer.concat(chunks);
        if (admitted.signal.aborted || body.length !== Number(request.headers['content-length']) || !body.length) throw new Error('native-provider-request-denied');
        const parsed: unknown = JSON.parse(body.toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('native-provider-request-denied');
        const payload = parsed as Record<string,unknown>;
        const maxTokens = payload[endpoint.provider==='codex'?'max_output_tokens':'max_tokens'];
        // Exact model and bounded simple JSON call only: no server-side tool execution or streams.
        if (payload.model !== approvedModel || typeof maxTokens !== 'number' || !Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 4096
          || body.length + maxTokens + 256 > ceiling || (payload.stream !== undefined && payload.stream !== false)) throw new Error('native-provider-request-denied');
        if (endpoint.provider === 'codex') {
          if (Object.keys(payload).some(key=>!['model','input','max_output_tokens','stream','store'].includes(key))
            || typeof payload.input !== 'string' || (payload.store !== undefined && payload.store !== false)) throw new Error('native-provider-request-denied');
          payload.store=false;
        } else {
          if (Object.keys(payload).some(key=>!['model','messages','max_tokens','system','stream'].includes(key))
            || (payload.system !== undefined && typeof payload.system !== 'string') || !Array.isArray(payload.messages) || !payload.messages.length
            || payload.messages.some(message=>!message || typeof message!=='object' || Array.isArray(message)
              || Object.keys(message).some(key=>!['role','content'].includes(key)) || !['user','assistant'].includes(message.role) || typeof message.content!=='string')) throw new Error('native-provider-request-denied');
        }
        const result = await (fixture ?? exchange)(endpoint, Buffer.from(JSON.stringify(payload)), AbortSignal.any([admitted.signal,AbortSignal.timeout(timeout)]));
        if (admitted.signal.aborted || result.status < 200 || result.status > 599 || result.status >= 300 && result.status < 400 || result.body.length > maxResponse || result.contentType !== 'application/json') throw new Error('native-provider-response-denied');
        response.writeHead(result.status,{'content-type':'application/json','content-length':result.body.length,'cache-control':'no-store','connection':'close'});response.end(result.body);
      } catch { if (!response.destroyed) reject(response,502); }
      finally { clear(); admitted.signal.removeEventListener('abort',abort); }
    })(); });
  });
  server.on('connect',(_request,socket)=>socket.destroy());server.on('upgrade',(_request,socket)=>socket.destroy());
  server.on('checkContinue',(request,response)=>{response.once('finish',()=>request.destroy());reject(response);});
  server.on('checkExpectation',(request,response)=>{response.once('finish',()=>request.destroy());reject(response);});
  server.maxConnections = 4;
  await new Promise<void>((resolve,reject) => { server.once('error',reject);server.listen(socketPath,()=>{server.removeListener('error',reject);resolve();}); });
  try { await chmod(socketPath,0o600); } catch { server.close(); throw new Error('native-provider-endpoint-denied'); }
  return {
    openPrompt(model,admittedTokens) {
      if (model !== approvedModel || !Number.isSafeInteger(admittedTokens) || admittedTokens < 1 || gate || active) throw new Error('native-provider-endpoint-denied');
      const admitted = new AbortController();gate = admitted;consumed = false;tokenCeiling = admittedTokens;
      return () => {if (gate===admitted) { gate=undefined;admitted.abort(); }};
    },
    async close() { gate?.abort();gate=undefined;server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve())); },
  };
}
