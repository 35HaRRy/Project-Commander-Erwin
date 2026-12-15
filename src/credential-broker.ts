import { spawn } from 'node:child_process';
import type { CredentialMaterial, CredentialRequest } from './isolated-build.js';

export function splitCommandLine(value: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: 'single' | 'double' | null = null;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (quote === 'double' && char === '\\') {
      current += value[i + 1] ?? '';
      i++;
    } else if (quote === 'double' && char === '"') {
      quote = null;
    } else if (quote === 'single' && char === "'") {
      quote = null;
    } else if (!quote && char === '"') {
      quote = 'double';
    } else if (!quote && char === "'") {
      quote = 'single';
    } else if (!quote && /\s/.test(char)) {
      if (current) {
        parts.push(current);
        current = '';
      }
    } else {
      current += char;
    }
  }
  if (quote) throw new Error('PC_ERWIN_CREDENTIAL_BROKER_COMMAND has an unterminated quote.');
  if (current) parts.push(current);
  return parts;
}

export async function invokeCredentialBroker(commandLine: string, request: CredentialRequest): Promise<CredentialMaterial> {
  const [command, ...args] = splitCommandLine(commandLine);
  if (!command) throw new Error('PC_ERWIN_CREDENTIAL_BROKER_COMMAND is empty.');
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, [...args, JSON.stringify(request)], { stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('The credential broker timed out.'));
    }, 15_000);
    timer.unref();
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`The credential broker exited ${code}; broker stderr is intentionally not recorded.`));
        return;
      }
      try {
        resolvePromise(JSON.parse(stdout) as CredentialMaterial);
      } catch {
        reject(new Error('The credential broker did not return a JSON object.'));
      }
    });
  });
}

