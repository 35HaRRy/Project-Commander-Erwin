import { accessSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildFixtureDashboard, startFixtureDashboardServer } from './build-dashboard-fixtures.mjs';

const committedReferenceDir = resolve('docs/dashboard/reference');
const explicitBaseUrl = process.env.DASHBOARD_URL?.trim() || null;
const outputDir = resolve(process.env.DASHBOARD_CAPTURE_DIR ?? committedReferenceDir);
const args = process.argv.slice(2);
const hasApproveFlag = args.includes('--approve-baseline-update') || process.env.APPROVE_BASELINE_UPDATE === '1';
const reasonArg = args.find((arg) => arg.startsWith('--reason='))?.slice('--reason='.length);
const reviewReason = (reasonArg ?? process.env.BASELINE_UPDATE_REASON ?? '').trim();
const reviewerArg = args.find((arg) => arg.startsWith('--reviewed-by='))?.slice('--reviewed-by='.length);
const reviewedBy = (reviewerArg ?? process.env.BASELINE_REVIEWED_BY ?? 'developer').trim();

if (outputDir === committedReferenceDir && (!hasApproveFlag || !reviewReason)) {
  console.error(
    'Refusing to overwrite committed baseline screenshots in docs/dashboard/reference without review approval.\n'
    + 'Inspect visual differences first, then rerun with APPROVE_BASELINE_UPDATE=1 BASELINE_UPDATE_REASON="<reason>" '
    + '(or --approve-baseline-update --reason="<reason>").',
  );
  process.exit(1);
}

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
  ['baseline-components-desktop.png', 'baseline?fixture=baseline', 1440, 1000],
  ['baseline-components-mobile.png', 'baseline?fixture=baseline', 390, 844],
  ['agents-settings-desktop.png', 'settings/agents?fixture=settings', 1440, 1000],
  ['agents-settings-mobile.png', 'settings/agents?fixture=settings', 390, 844],
  ['agents-settings-empty-desktop.png', 'settings/agents?fixture=empty', 1440, 1000],
  ['agents-settings-empty-mobile.png', 'settings/agents?fixture=empty', 390, 844],
  ['agents-settings-stale-desktop.png', 'settings/agents?fixture=stale', 1440, 1000],
  ['agents-settings-stale-mobile.png', 'settings/agents?fixture=stale', 390, 844],
  ['project-health-desktop.png', 'health?fixture=health', 1440, 1000],
  ['project-health-mobile.png', 'health?fixture=health', 390, 844],
  ['project-health-empty-desktop.png', 'health?fixture=empty', 1440, 1000],
  ['project-health-empty-mobile.png', 'health?fixture=empty', 390, 844],
  ['project-health-stale-desktop.png', 'health?fixture=stale', 1440, 1000],
  ['project-health-stale-mobile.png', 'health?fixture=stale', 390, 844],
  ['budgets-quotas-desktop.png', 'budgets?fixture=budgets', 1440, 1000],
  ['budgets-quotas-mobile.png', 'budgets?fixture=budgets', 390, 844],
  ['budgets-quotas-empty-desktop.png', 'budgets?fixture=empty', 1440, 1000],
  ['budgets-quotas-empty-mobile.png', 'budgets?fixture=empty', 390, 844],
  ['budgets-quotas-stale-desktop.png', 'budgets?fixture=stale', 1440, 1000],
  ['budgets-quotas-stale-mobile.png', 'budgets?fixture=stale', 390, 844],
  ['run-reports-desktop.png', 'reports?fixture=reports', 1440, 1000],
  ['run-reports-mobile.png', 'reports?fixture=reports', 390, 844],
  ['run-reports-empty-desktop.png', 'reports?fixture=empty', 1440, 1000],
  ['run-reports-empty-mobile.png', 'reports?fixture=empty', 390, 844],
  ['run-reports-stale-desktop.png', 'reports?fixture=stale', 1440, 1000],
  ['run-reports-stale-mobile.png', 'reports?fixture=stale', 390, 844],
];

mkdirSync(outputDir, { recursive: true });
const capturedScreens = [];
let fixtureBuildDir = null;
let fixtureServer = null;
let baseUrl = explicitBaseUrl;

if (!baseUrl) {
  fixtureBuildDir = mkdtempSync(join(tmpdir(), 'dashboard-fixtures-dist-'));
  buildFixtureDashboard(fixtureBuildDir);
  fixtureServer = await startFixtureDashboardServer(fixtureBuildDir);
  baseUrl = fixtureServer.url;
}

function runChromeCapture(argsList) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(chrome, argsList, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.once('error', rejectPromise);
    child.once('close', (status) => resolvePromise({ status, stdout, stderr }));
  });
}

try {
  for (const [name, route, width, height] of captures) {
    const target = join(outputDir, name);
    const profile = mkdtempSync(join(tmpdir(), 'dashboard-capture-'));
    try {
      const result = await runChromeCapture([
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
      ]);
      if (result.status !== 0) throw new Error(`Chrome capture failed for ${name}: ${result.stderr || result.stdout}`);
      if (!statSync(target).size) throw new Error(`Chrome wrote an empty capture for ${name}`);
      const sha256 = createHash('sha256').update(readFileSync(target)).digest('hex');
      capturedScreens.push({ file: name, route, width, height, sha256 });
      console.log(`${name}: ${width}x${height}`);
    } finally {
      rmSync(profile, { recursive: true, force: true });
    }
  }
} finally {
  if (fixtureServer) await fixtureServer.close();
  if (fixtureBuildDir) rmSync(fixtureBuildDir, { recursive: true, force: true });
}

if (outputDir === committedReferenceDir) {
  const manifestPath = join(committedReferenceDir, 'baseline-manifest.json');
  const existing = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : null;
  const manifest = {
    version: 1,
    fixtureNow: '2026-12-16T12:00:00.000Z',
    source: existing?.source ?? {
      selectedCandidate: 'ai-studio',
      adaptationStatus: 'completed',
      comparisonIssue: 18,
      adaptationIssue: 19,
      referencePath: 'docs/dashboard/ai-studio-reference',
      designName: 'AI Studio Classic Dashboard (dark, sky)',
    },
    tokens: {
      stylesheet: 'dashboard/src/theme/tokens.css',
      module: 'src/dashboard-baseline.ts',
      groups: ['color', 'type', 'spacing', 'radii'],
    },
    components: {
      module: 'dashboard/src/components.tsx',
      navigation: ['Shell', 'Navigation'],
      tables: ['DataTable'],
      statusLabels: ['StatusLabel', 'Badge', 'GateBadge'],
      approvalDialogs: ['ApprovalDialog', 'OutcomeNotice'],
    },
    screens: capturedScreens,
    baselineReview: {
      reviewedBy,
      reason: reviewReason,
      updatedAt: new Date().toISOString(),
    },
  };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Updated ${manifestPath}`);
}
