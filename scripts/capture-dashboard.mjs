import { accessSync, mkdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const baseUrl = process.env.DASHBOARD_URL ?? 'http://127.0.0.1:3000/dashboard/';
const outputDir = resolve(process.env.DASHBOARD_CAPTURE_DIR ?? 'docs/dashboard/reference');
const chromeCandidates = [
  process.env.CHROME_BIN,
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  `${process.env.HOME}/.local/bin/google-chrome`,
].filter(Boolean);
const chrome = chromeCandidates.find((candidate) => {
  try { accessSync(candidate); return true; } catch { return false; }
});
if (!chrome) throw new Error('Chrome or Chromium is required. Set CHROME_BIN to the browser executable.');

const captures = [
  ['queue-desktop.png', '?fixture=queue', 1440, 1000],
  ['queue-mobile.png', '?fixture=queue', 390, 844],
  ['task-detail-desktop.png', 'tasks/BETA-42/2?fixture=pr', 1440, 1000],
  ['task-detail-mobile.png', 'tasks/BETA-42/2?fixture=pr', 390, 844],
  ['state-loading-desktop.png', '?fixture=loading', 1440, 1000],
  ['state-loading-mobile.png', '?fixture=loading', 390, 844],
  ['state-empty-desktop.png', '?fixture=empty', 1440, 1000],
  ['state-empty-mobile.png', '?fixture=empty', 390, 844],
  ['state-error-desktop.png', '?fixture=error', 1440, 1000],
  ['state-error-mobile.png', '?fixture=error', 390, 844],
  ['state-stale-desktop.png', 'tasks/BETA-42/2?fixture=stale', 1440, 1000],
  ['state-stale-mobile.png', 'tasks/BETA-42/2?fixture=stale', 390, 844],
];

mkdirSync(outputDir, { recursive: true });
for (const [name, route, width, height] of captures) {
  const target = join(outputDir, name);
  const profile = mkdtempSync(join(tmpdir(), 'dashboard-capture-'));
  try {
    const result = spawnSync(chrome, [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--hide-scrollbars',
      '--force-prefers-reduced-motion',
      '--disable-partial-raster',
      '--force-device-scale-factor=1',
      '--virtual-time-budget=3000',
      `--user-data-dir=${profile}`,
      `--window-size=${width},${height}`,
      `--screenshot=${target}`,
      new URL(route, baseUrl).toString(),
    ], { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`Chrome capture failed for ${name}: ${result.stderr || result.stdout}`);
    if (!statSync(target).size) throw new Error(`Chrome wrote an empty capture for ${name}`);
    console.log(`${name}: ${width}x${height}`);
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}
