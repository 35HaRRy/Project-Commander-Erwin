import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { validateBaselineManifest } from '../dist/dashboard-baseline.js';

const expected = {
  'queue-desktop.png': [1440, 1000],
  'queue-mobile.png': [390, 844],
  'task-detail-desktop.png': [1440, 1000],
  'task-detail-mobile.png': [390, 844],
  'state-loading-desktop.png': [1440, 1000],
  'state-loading-mobile.png': [390, 844],
  'state-empty-desktop.png': [1440, 1000],
  'state-empty-mobile.png': [390, 844],
  'state-error-desktop.png': [1440, 1000],
  'state-error-mobile.png': [390, 844],
  'state-stale-desktop.png': [1440, 1000],
  'state-stale-mobile.png': [390, 844],
  'baseline-components-desktop.png': [1440, 1000],
  'baseline-components-mobile.png': [390, 844],
  'agents-settings-desktop.png': [1440, 1000],
  'agents-settings-mobile.png': [390, 844],
  'agents-settings-empty-desktop.png': [1440, 1000],
  'agents-settings-empty-mobile.png': [390, 844],
  'agents-settings-stale-desktop.png': [1440, 1000],
  'agents-settings-stale-mobile.png': [390, 844],
  'project-health-desktop.png': [1440, 1000],
  'project-health-mobile.png': [390, 844],
  'project-health-empty-desktop.png': [1440, 1000],
  'project-health-empty-mobile.png': [390, 844],
  'project-health-stale-desktop.png': [1440, 1000],
  'project-health-stale-mobile.png': [390, 844],
  'budgets-quotas-desktop.png': [1440, 1000],
  'budgets-quotas-mobile.png': [390, 844],
  'budgets-quotas-empty-desktop.png': [1440, 1000],
  'budgets-quotas-empty-mobile.png': [390, 844],
  'budgets-quotas-stale-desktop.png': [1440, 1000],
  'budgets-quotas-stale-mobile.png': [390, 844],
  'run-reports-desktop.png': [1440, 1000],
  'run-reports-mobile.png': [390, 844],
  'run-reports-empty-desktop.png': [1440, 1000],
  'run-reports-empty-mobile.png': [390, 844],
  'run-reports-stale-desktop.png': [1440, 1000],
  'run-reports-stale-mobile.png': [390, 844],
};

function pngSize(file) {
  const png = readFileSync(file);
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  return [png.readUInt32BE(16), png.readUInt32BE(20)];
}

function hash(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}


function paeth(left, above, upperLeft) {
  const estimate = left + above - upperLeft;
  const leftDistance = Math.abs(estimate - left);
  const aboveDistance = Math.abs(estimate - above);
  const upperLeftDistance = Math.abs(estimate - upperLeft);
  if (leftDistance <= aboveDistance && leftDistance <= upperLeftDistance) return left;
  return aboveDistance <= upperLeftDistance ? above : upperLeft;
}

function decodePng(file) {
  const png = readFileSync(file);
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  let offset = 8;
  let header = null;
  const compressed = [];
  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.subarray(offset + 4, offset + 8).toString('ascii');
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      header = {
        width: data.readUInt32BE(0), height: data.readUInt32BE(4), bitDepth: data[8], colorType: data[9],
        compression: data[10], filter: data[11], interlace: data[12],
      };
    }
    if (type === 'IDAT') compressed.push(data);
    if (type === 'IEND') break;
    offset += length + 12;
  }
  assert.ok(header, 'PNG has an IHDR chunk');
  assert.deepEqual([header.bitDepth, header.colorType, header.compression, header.filter, header.interlace], [8, 2, 0, 0, 0],
    'capture uses the expected non-interlaced 8-bit RGB PNG format');
  const bytesPerPixel = 3;
  const stride = header.width * bytesPerPixel;
  const packed = inflateSync(Buffer.concat(compressed));
  const pixels = Buffer.alloc(header.height * stride);
  let input = 0;
  for (let y = 0; y < header.height; y++) {
    const filter = packed[input++];
    const row = y * stride;
    const prior = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const raw = packed[input++];
      const left = x >= bytesPerPixel ? pixels[row + x - bytesPerPixel] : 0;
      const above = y > 0 ? pixels[prior + x] : 0;
      const upperLeft = y > 0 && x >= bytesPerPixel ? pixels[prior + x - bytesPerPixel] : 0;
      let value;
      if (filter === 0) value = raw;
      else if (filter === 1) value = raw + left;
      else if (filter === 2) value = raw + above;
      else if (filter === 3) value = raw + Math.floor((left + above) / 2);
      else if (filter === 4) value = raw + paeth(left, above, upperLeft);
      else throw new Error(`Unsupported PNG filter ${filter}`);
      pixels[row + x] = value & 0xff;
    }
  }
  assert.equal(input, packed.length);
  return { width: header.width, height: header.height, pixels };
}

// Browser font rasterization varies across operating systems; averaged blocks keep this
// baseline sensitive to layout and color changes without requiring identical glyph edges.
function summarizeBlocks(image, blockSize = 16) {
  const columns = Math.ceil(image.width / blockSize);
  const rows = Math.ceil(image.height / blockSize);
  const totals = new Float64Array(columns * rows * 3);
  const counts = new Uint32Array(columns * rows);
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      const block = Math.floor(y / blockSize) * columns + Math.floor(x / blockSize);
      const pixel = (y * image.width + x) * 3;
      totals[block * 3] += image.pixels[pixel];
      totals[block * 3 + 1] += image.pixels[pixel + 1];
      totals[block * 3 + 2] += image.pixels[pixel + 2];
      counts[block] += 1;
    }
  }
  const averages = new Float64Array(columns * rows * 3);
  for (let block = 0; block < columns * rows; block++) {
    for (let channel = 0; channel < 3; channel++) {
      averages[block * 3 + channel] = totals[block * 3 + channel] / counts[block];
    }
  }
  return { columns, rows, averages };
}

function compareVisualBlocks(actual, reference) {
  assert.equal(actual.width, reference.width);
  assert.equal(actual.height, reference.height);
  const left = summarizeBlocks(actual);
  const right = summarizeBlocks(reference);
  let changed = 0;
  let deltaTotal = 0;
  const blockCount = left.columns * left.rows;
  for (let block = 0; block < blockCount; block++) {
    const red = Math.abs(left.averages[block * 3] - right.averages[block * 3]);
    const green = Math.abs(left.averages[block * 3 + 1] - right.averages[block * 3 + 1]);
    const blue = Math.abs(left.averages[block * 3 + 2] - right.averages[block * 3 + 2]);
    deltaTotal += red + green + blue;
    if (Math.max(red, green, blue) > 32) changed += 1;
  }
  return {
    changedRatio: changed / blockCount,
    meanChannelDelta: deltaTotal / (blockCount * 3),
  };
}

function assertMatchesReference(actualFile, referenceFile, name) {
  const difference = compareVisualBlocks(decodePng(actualFile), decodePng(referenceFile));
  assert.ok(difference.changedRatio <= 0.02,
    `${name} differs from the committed reference in ${(difference.changedRatio * 100).toFixed(2)}% of 16px blocks`);
  assert.ok(difference.meanChannelDelta <= 8,
    `${name} differs from the committed reference by mean channel delta ${difference.meanChannelDelta.toFixed(2)}`);
}

function capture(directory) {
  execFileSync(process.execPath, ['scripts/capture-dashboard.mjs'], {
    stdio: 'pipe',
    env: { ...process.env, DASHBOARD_CAPTURE_DIR: directory },
  });
}

test('committed baseline manifest matches every reference screenshot and requires review for updates', () => {
  const manifest = JSON.parse(readFileSync('docs/dashboard/reference/baseline-manifest.json', 'utf8'));
  const validation = validateBaselineManifest(manifest);
  assert.deepEqual(validation, { valid: true, errors: [] });

  const byFile = new Map(manifest.screens.map((screen) => [screen.file, screen]));
  assert.equal(byFile.size, Object.keys(expected).length, 'manifest covers every expected reference capture');
  for (const [name, [width, height]] of Object.entries(expected)) {
    const entry = byFile.get(name);
    assert.ok(entry, `manifest includes ${name}`);
    assert.deepEqual([entry.width, entry.height], [width, height], `${name} manifest size matches`);
    const file = join('docs/dashboard/reference', name);
    assert.deepEqual(pngSize(file), [width, height], `${name} file size matches`);
    assert.equal(entry.sha256, hash(file), `${name} sha256 matches the committed reference PNG`);
  }

  const env = { ...process.env };
  delete env.APPROVE_BASELINE_UPDATE;
  delete env.BASELINE_UPDATE_REASON;
  delete env.DASHBOARD_CAPTURE_DIR;
  const blocked = spawnSync(process.execPath, ['scripts/capture-dashboard.mjs'], {
    encoding: 'utf8',
    env,
  });
  assert.notEqual(blocked.status, 0, 'updating committed reference screenshots without review approval must fail');
  assert.match(`${blocked.stderr}\n${blocked.stdout}`, /review|APPROVE_BASELINE_UPDATE/i);
});

test('dashboard captures are reproducible at fixed desktop and mobile viewport sizes', { timeout: 60_000 }, () => {
  const first = mkdtempSync(join(tmpdir(), 'dashboard-visual-a-'));
  const second = mkdtempSync(join(tmpdir(), 'dashboard-visual-b-'));
  try {
    capture(first);
    capture(second);
    for (const [name, size] of Object.entries(expected)) {
      assert.deepEqual(pngSize(join(first, name)), size, `${name} uses its expected viewport size`);
      assert.deepEqual(pngSize(join('docs/dashboard/reference', name)), size, `${name} reference uses its expected viewport size`);
      assert.equal(hash(join(first, name)), hash(join(second, name)), `${name} is reproducible with fixed data and time`);
      assertMatchesReference(join(first, name), join('docs/dashboard/reference', name), name);
    }
    const reference = decodePng(join('docs/dashboard/reference', 'queue-desktop.png'));
    const altered = { ...reference, pixels: Buffer.from(reference.pixels) };
    for (let y = 0; y < Math.floor(reference.height * 0.25); y++) {
      for (let x = 0; x < reference.width; x++) {
        const pixel = (y * reference.width + x) * 3;
        altered.pixels[pixel] = 220;
        altered.pixels[pixel + 1] = 20;
        altered.pixels[pixel + 2] = 20;
      }
    }
    assert.ok(compareVisualBlocks(altered, reference).changedRatio > 0.02, 'block comparison detects a material visual difference');
    assert.notEqual(hash(join(first, 'queue-desktop.png')), hash(join(first, 'task-detail-desktop.png')));
    assert.notEqual(hash(join(first, 'queue-desktop.png')), hash(join(first, 'queue-mobile.png')));
    assert.notEqual(hash(join(first, 'agents-settings-desktop.png')), hash(join(first, 'agents-settings-mobile.png')));
    assert.notEqual(hash(join(first, 'agents-settings-desktop.png')), hash(join(first, 'queue-desktop.png')));
  } finally {
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  }
});
