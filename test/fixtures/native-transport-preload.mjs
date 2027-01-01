// Trusted test harness only. Not included in the production build context.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const runtime = existsSync('/app/dist/native-runtime.js')
  ? '/app/dist/native-runtime.js' : fileURLToPath(new URL('../../dist/native-runtime.js', import.meta.url));
const { installNativeFixtureTransport } = await import(runtime);
installNativeFixtureTransport(async input => ({
  child: spawn(input.command, input.args ?? [], { cwd: input.cwd, env: input.env, stdio: ['pipe', 'pipe', 'pipe'] }),
  close: async () => undefined,
}));
