/** Image-pinned adapter-side shim. Only listens on private loopback inside the
 * network-none container; forwards fixed JSON requests to one broker socket. */
import { createServer, request } from 'node:http';
import { spawn } from 'node:child_process';
import { nativeProviderEndpoint } from './native-provider-gateway.js';

async function main(): Promise<void> {
  const [name, executable, ...args] = process.argv.slice(2);
  const endpoint = nativeProviderEndpoint(name);
  if (!/^\/[A-Za-z0-9._/-]+$/.test(executable ?? '')) throw new Error('native-provider-shim-denied');
  const server = createServer({maxHeaderSize:4096,requestTimeout:30000,headersTimeout:5000}, (incoming,outgoing) => {
    const length = incoming.headers['content-length'];
    if (incoming.method !== 'POST' || incoming.url !== endpoint.route || !length || !/^[1-9]\d{0,6}$/.test(length) || Number(length)>1024*1024
      || incoming.headers['transfer-encoding']!==undefined || Object.keys(incoming.headers).some(key=>/^(?:authorization|proxy-authorization|cookie|x-api-key|x-auth-token|forwarded|x-forwarded-.*)$/i.test(key))) {
      outgoing.writeHead(403,{'connection':'close'});outgoing.end();incoming.resume();return;
    }
    // Validate and buffer the bounded local body before opening the broker
    // connection. Do not pipe partial or unbounded input into the worker.
    const chunks: Buffer[]=[];let size=0;
    incoming.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>Number(length))incoming.destroy();else chunks.push(chunk);});
    incoming.on('error',()=>outgoing.destroy());
    incoming.once('end',()=>{
      if(outgoing.destroyed||size!==Number(length)){outgoing.destroy();return;}
      const upstream = request({socketPath:'/run/erwin-provider.sock',method:'POST',path:endpoint.route,agent:false,timeout:30000,headers:{host:'erwin-provider-gateway','content-type':'application/json','content-length':length}}, response=>{
        outgoing.writeHead(response.statusCode??502,{'content-type':'application/json','connection':'close'});response.pipe(outgoing);
      });
      upstream.on('error',error=>{
        const code=(error as NodeJS.ErrnoException).code;
        // Stable transport category only; never raw path, headers, body or error.
        const reason=['ENOENT','EACCES','EPERM','ECONNREFUSED','ECONNRESET','EPIPE','ETIMEDOUT'].includes(code??'')?code:'unavailable';
        process.stderr.write(`native-provider-gateway-${reason}\n`);
        if(!outgoing.headersSent)outgoing.writeHead(502);outgoing.end();
      });
      upstream.on('timeout',()=>upstream.destroy());outgoing.on('close',()=>upstream.destroy());upstream.end(Buffer.concat(chunks));
    });
  });
  server.on('connect',(_r,s)=>s.destroy());server.on('upgrade',(_r,s)=>s.destroy());
  server.on('checkContinue',(_r,s)=>{s.writeHead(403);s.end();});
  await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>resolve());});
  const address=server.address();if(!address||typeof address==='string')throw new Error('native-provider-shim-denied');
  const base=`http://127.0.0.1:${address.port}${endpoint.basePath}`;
  const scopedEnv = Object.fromEntries(['PATH','HOME','TMPDIR','XDG_CONFIG_HOME','XDG_CACHE_HOME','CLAUDE_CONFIG_DIR','CODEX_HOME'].filter(key=>process.env[key]!==undefined).map(key=>[key,process.env[key]]));
  const child=spawn(executable,args,{stdio:'inherit',env:{...scopedEnv,[endpoint.provider==='codex'?'OPENAI_BASE_URL':'ANTHROPIC_BASE_URL']:base}});
  const stop=()=>child.kill('SIGTERM');process.on('SIGTERM',stop);process.on('SIGINT',stop);
  const code=await new Promise<number>(resolve=>{child.once('error',()=>resolve(1));child.once('exit',code=>resolve(code??1));});
  server.closeAllConnections();server.close();process.exitCode=code;
}
void main().catch(()=>{process.exitCode=1;});
