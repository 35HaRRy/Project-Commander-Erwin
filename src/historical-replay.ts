import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { bundleWorkflowCode, Worker, type WorkflowBundleWithSourceMap } from '@temporalio/worker';

export interface HistoricalWorkflowEntryMeta {
  id: string;
  workflowType: 'lead' | 'jiraLead';
  workflowVersion: 'lead-v1' | 'lead-v2';
  waitPoint: 'approval' | 'retry' | 'recovery';
  inFlight: boolean;
  workflowId: string;
  description: string;
  file: string;
  eventCount: number;
}

export interface HistoricalWorkflowManifest {
  schemaVersion: number;
  note: string;
  histories: HistoricalWorkflowEntryMeta[];
}

export interface LoadedHistoricalWorkflowEntry {
  meta: HistoricalWorkflowEntryMeta;
  history: Record<string, unknown>;
  rawJson: string;
}

export interface HistoricalWorkflowCorpus {
  manifest: HistoricalWorkflowManifest;
  entries: LoadedHistoricalWorkflowEntry[];
}

export interface ReplayHistoricalWorkflowsOptions {
  corpusDir?: string;
  workflowsPath?: string;
  workflowBundle?: WorkflowBundleWithSourceMap;
  onlyIds?: string[];
}

export interface HistoricalReplayResult {
  id: string;
  workflowId: string;
  workflowType: HistoricalWorkflowEntryMeta['workflowType'];
  workflowVersion: HistoricalWorkflowEntryMeta['workflowVersion'];
  waitPoint: HistoricalWorkflowEntryMeta['waitPoint'];
  eventCount: number;
  replayed: true;
}

export const DEFAULT_HISTORICAL_CORPUS_DIR = resolve(__dirname, '../test/fixtures/workflow-histories');

const SANITIZED_IDENTITY = 'worker@sanitized';
const SENSITIVE_PATTERNS: ReadonlyArray<RegExp> = [
  /\b(?:sk-[a-zA-Z0-9]{16,}|ghp_[a-zA-Z0-9]{10,}|xox[baprs]-[a-zA-Z0-9-]+)\b/,
  /\bBearer\s+[A-Za-z0-9._-]{10,}\b/,
  /\bpostgres(?:ql)?:\/\/[^\s"]+/i,
  /\/(?:home|Users)\/[A-Za-z0-9._-]+\//,
];

export function assertSanitizedHistory(
  history: Record<string, unknown>,
  rawJson: string,
  fileLabel: string,
): void {
  const events = Array.isArray(history.events) ? history.events : [];
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    for (const value of Object.values(event as Record<string, unknown>)) {
      if (value && typeof value === 'object' && 'identity' in value) {
        const identity = (value as { identity?: unknown }).identity;
        if (typeof identity === 'string' && identity.length > 0 && identity !== SANITIZED_IDENTITY) {
          throw new Error(
            `Historical fixture ${fileLabel} contains unsanitized worker identity "${identity}" (expected "${SANITIZED_IDENTITY}")`,
          );
        }
      }
    }
  }
  for (const pattern of SENSITIVE_PATTERNS) {
    if (pattern.test(rawJson)) {
      throw new Error(`Historical fixture ${fileLabel} matched sensitive pattern ${pattern.source}`);
    }
  }
}

export async function loadHistoricalWorkflowCorpus(
  corpusDir: string = DEFAULT_HISTORICAL_CORPUS_DIR,
): Promise<HistoricalWorkflowCorpus> {
  const manifestRaw = await readFile(join(corpusDir, 'manifest.json'), 'utf8');
  const manifest = JSON.parse(manifestRaw) as HistoricalWorkflowManifest;
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.histories) || manifest.histories.length === 0) {
    throw new Error(`Invalid historical workflow manifest in ${corpusDir}`);
  }
  const entries: LoadedHistoricalWorkflowEntry[] = [];
  for (const meta of manifest.histories) {
    const rawJson = await readFile(join(corpusDir, meta.file), 'utf8');
    const history = JSON.parse(rawJson) as Record<string, unknown>;
    assertSanitizedHistory(history, rawJson, meta.file);
    entries.push({ meta, history, rawJson });
  }
  return { manifest, entries };
}

export async function replayHistoricalWorkflows(
  options: ReplayHistoricalWorkflowsOptions = {},
): Promise<HistoricalReplayResult[]> {
  const corpusDir = options.corpusDir ?? DEFAULT_HISTORICAL_CORPUS_DIR;
  const workflowsPath = options.workflowsPath ?? require.resolve('./workflows');
  const corpus = await loadHistoricalWorkflowCorpus(corpusDir);
  const selectedEntries = options.onlyIds
    ? corpus.entries.filter((entry) => options.onlyIds?.includes(entry.meta.id))
    : corpus.entries;

  if (selectedEntries.length === 0) {
    throw new Error(`No historical workflows matched filter: ${JSON.stringify(options.onlyIds ?? [])}`);
  }

  const workflowBundle = options.workflowBundle ?? await bundleWorkflowCode({ workflowsPath });
  const results: HistoricalReplayResult[] = [];
  for (const { meta, history } of selectedEntries) {
    await Worker.runReplayHistory(
      { workflowBundle },
      history as unknown as Parameters<typeof Worker.runReplayHistory>[1],
      meta.workflowId,
    );
    results.push({
      id: meta.id,
      workflowId: meta.workflowId,
      workflowType: meta.workflowType,
      workflowVersion: meta.workflowVersion,
      waitPoint: meta.waitPoint,
      eventCount: meta.eventCount,
      replayed: true,
    });
  }
  return results;
}

async function main(): Promise<void> {
  const results = await replayHistoricalWorkflows();
  console.log(`Historical Temporal workflow replay passed for ${results.length} histories:`);
  for (const result of results) {
    console.log(
      `  - ${result.id} (${result.workflowType} ${result.workflowVersion} @ ${result.waitPoint}, ${result.eventCount} events)`,
    );
  }
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
