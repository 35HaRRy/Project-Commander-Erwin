import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { accessSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

function chromeExecutable() {
  const candidates = [
    process.env.CHROME_BIN,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    `${process.env.HOME}/.local/bin/google-chrome`,
  ].filter(Boolean);
  return candidates.find((candidate) => {
    try { accessSync(candidate); return true; } catch { return false; }
  });
}

async function openSocket(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  return socket;
}

export async function launchChromePage() {
  const chrome = chromeExecutable();
  if (!chrome) throw new Error('Chrome or Chromium is required for browser-driven dashboard tests. Set CHROME_BIN.');
  const profile = await mkdtemp(join(tmpdir(), 'dashboard-browser-'));
  const child = spawn(chrome, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--remote-debugging-port=0',
    '--remote-allow-origins=*',
    `--user-data-dir=${profile}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-4000); });

  let port = null;
  for (let attempt = 0; attempt < 400 && !port; attempt += 1) {
    port = await readFile(join(profile, 'DevToolsActivePort'), 'utf8')
      .then((content) => content.split('\n')[0].trim())
      .catch(() => null);
    if (!port) await delay(50);
  }
  if (!port) {
    child.kill('SIGTERM');
    await rm(profile, { recursive: true, force: true });
    throw new Error(`Chrome did not expose a DevTools port${stderr ? `: ${stderr.trim()}` : ''}`);
  }

  // DevToolsActivePort can be available before Chrome creates its first page.
  // Wait for the page itself so successive headless browser tests are reliable.
  let target;
  const targetDeadline = Date.now() + 5_000;
  do {
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1_000) })
      .then((response) => response.json()).catch(() => []);
    target = Array.isArray(targets) ? targets.find((candidate) => candidate.type === 'page') : undefined;
    if (!target) await delay(50);
  } while (!target && Date.now() < targetDeadline);
  if (!target) {
    child.kill('SIGTERM');
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    assert.fail('Chrome did not expose a page target');
  }
  const socket = await openSocket(target.webSocketDebuggerUrl);
  let nextId = 1;
  const pending = new Map();
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data));
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject, timer } = pending.get(message.id);
    pending.delete(message.id);
    clearTimeout(timer);
    if (message.error) reject(new Error(`${message.error.message}: ${message.error.data ?? ''}`));
    else resolve(message.result);
  });

  function send(method, params = {}) {
    const id = nextId;
    nextId += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for Chrome DevTools method ${method}`));
      }, 10_000);
      pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async function evaluate(expression) {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
      throw new Error(`Browser evaluation failed: ${result.exceptionDetails.text}`);
    }
    return result.result.value;
  }

  async function navigate(url) {
    await send('Page.enable');
    await send('Page.navigate', { url });
  }

  async function setViewport(width, height) {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  }

  async function close() {
    try { socket.close(); } catch {}
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit').catch(() => undefined);
      child.kill('SIGTERM');
      await Promise.race([exited, delay(2_000)]);
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  async function setCookie(cookie) {
    await send('Network.enable');
    await send('Network.setCookie', cookie);
  }

  async function pressEnter() {
    const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
    await send('Input.dispatchKeyEvent', { ...key, type: 'keyDown', text: '\r', unmodifiedText: '\r' });
    await send('Input.dispatchKeyEvent', { ...key, type: 'keyUp' });
  }

  async function insertText(text) {
    await send('Input.insertText', { text });
  }

  return { navigate, evaluate, setViewport, setCookie, pressEnter, insertText, close };
}

export async function untilBrowser(page, expression, description, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  do {
    try {
      if (await page.evaluate(expression)) return;
      lastError = null;
    } catch (error) {
      lastError = error;
    }
    await delay(100);
  } while (Date.now() < deadline);
  if (lastError) throw lastError;
  const text = await page.evaluate('document.body?.innerText ?? ""').catch(() => '');
  assert.fail(`Timed out waiting for ${description}. Browser text: ${text.slice(0, 1000)}`);
}
