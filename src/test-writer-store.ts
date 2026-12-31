import type { Pool } from 'pg';
import type { WorkspaceRevision } from './workspace-checkpoint';
import type { RunIdentity, RunKey } from './contracts';
import type { AcceptanceTestFailure, AcceptanceTestFileRecord } from './test-writer';

export interface AcceptanceTestEvidence {
  kind: 'simulated' | 'isolated-build';
  workspaceRevision?: WorkspaceRevision;
  status: 'failing';
  path: string | null;
  sha256: string | null;
  testsPassed: number | null;
  testsFailed: number;
  detail: string;
}

export interface SaveAcceptanceTestRunInput {
  planSha256: string;
  writerAgent: 'claude-code';
  writerMode: 'acp' | 'simulated';
  writeScope: string[];
  testFiles: AcceptanceTestFileRecord[];
  failingTests: AcceptanceTestFailure[];
  evidence: AcceptanceTestEvidence;
  detail: string;
}

export interface AcceptanceTestRunRecord extends SaveAcceptanceTestRunInput {
  jiraKey: string;
  run: number;
  workflowId: string;
  executionId: string;
  createdAt: string;
}

export interface AcceptanceTestStore {
  saveRun(run: RunIdentity, input: SaveAcceptanceTestRunInput): Promise<AcceptanceTestRunRecord>;
  readRun(run: RunKey, planSha256: string): Promise<AcceptanceTestRunRecord | null>;
  readLatestRun(run: RunKey): Promise<AcceptanceTestRunRecord | null>;
}

const shaPattern = /^[a-f0-9]{64}$/;

function validateFile(file: AcceptanceTestFileRecord, index: number): void {
  if (!file || typeof file.path !== 'string' || !file.path.trim()
    || !shaPattern.test(file.sha256)
    || typeof file.bytes !== 'number' || !Number.isInteger(file.bytes) || file.bytes < 1) {
    throw new Error(`Acceptance test file ${index + 1} is invalid.`);
  }
}

function validateFailure(failure: AcceptanceTestFailure, index: number): void {
  if (!failure || typeof failure.name !== 'string' || !failure.name.trim()
    || typeof failure.file !== 'string' || !failure.file.trim()
    || typeof failure.criterion !== 'string' || !failure.criterion.trim()
    || typeof failure.detail !== 'string' || !failure.detail.trim()) {
    throw new Error(`Failing acceptance test ${index + 1} is invalid.`);
  }
}

function validateEvidence(evidence: AcceptanceTestEvidence): void {
  if (!evidence || !['simulated', 'isolated-build'].includes(evidence.kind)
    || evidence.status !== 'failing'
    || typeof evidence.testsFailed !== 'number' || !Number.isInteger(evidence.testsFailed) || evidence.testsFailed < 1
    || (evidence.testsPassed !== null && (typeof evidence.testsPassed !== 'number' || !Number.isInteger(evidence.testsPassed) || evidence.testsPassed < 0))
    || (evidence.path !== null && typeof evidence.path !== 'string')
    || (evidence.sha256 !== null && (typeof evidence.sha256 !== 'string' || !shaPattern.test(evidence.sha256)))
    || typeof evidence.detail !== 'string' || !evidence.detail.trim()) {
    throw new Error('Acceptance test evidence must record at least one failing acceptance test.');
  }
}

function normalizeInput(run: RunIdentity, input: SaveAcceptanceTestRunInput): AcceptanceTestRunRecord {
  if (!shaPattern.test(input.planSha256)) throw new Error('Acceptance test evidence must bind to a plan SHA-256.');
  if (input.writerAgent !== 'claude-code' || !['acp', 'simulated'].includes(input.writerMode)) {
    throw new Error('Acceptance test writer identity is invalid.');
  }
  if (!Array.isArray(input.writeScope) || input.writeScope.length !== 1 || input.writeScope[0] !== `test/acceptance/${run.jiraKey}/`) {
    throw new Error('Acceptance test write scope must be exactly the Run test acceptance directory.');
  }
  if (!Array.isArray(input.testFiles) || !input.testFiles.length) throw new Error('Acceptance test files are required.');
  input.testFiles.forEach(validateFile);
  if (!Array.isArray(input.failingTests) || !input.failingTests.length) {
    throw new Error('The Test writer must record at least one failing acceptance test.');
  }
  input.failingTests.forEach(validateFailure);
  validateEvidence(input.evidence);
  if (input.evidence.testsFailed !== input.failingTests.length) {
    throw new Error('Acceptance test evidence failing-test count must match the recorded failing acceptance tests.');
  }
  if (typeof input.detail !== 'string' || !input.detail.trim() || input.detail.length > 2000) {
    throw new Error('Acceptance test detail must be a nonempty string of at most 2000 characters.');
  }
  return {
    ...structuredClone(input),
    jiraKey: run.jiraKey,
    run: run.run,
    workflowId: run.workflowId,
    executionId: run.executionId,
    createdAt: new Date().toISOString(),
  };
}

interface AcceptanceTestRow {
  workflowId: string;
  executionId: string;
  writerAgent: 'claude-code';
  writerMode: 'acp' | 'simulated';
  planSha256: string;
  writeScope: string[];
  testFiles: AcceptanceTestFileRecord[];
  failingTests: AcceptanceTestFailure[];
  evidence: AcceptanceTestEvidence;
  detail: string;
  createdAt: Date | string;
}

function rowToRecord(row: AcceptanceTestRow, run: RunKey): AcceptanceTestRunRecord {
  return {
    jiraKey: run.jiraKey,
    run: run.run,
    workflowId: row.workflowId,
    executionId: row.executionId,
    writerAgent: row.writerAgent,
    writerMode: row.writerMode,
    planSha256: row.planSha256,
    writeScope: row.writeScope,
    testFiles: row.testFiles,
    failingTests: row.failingTests,
    evidence: row.evidence,
    detail: row.detail,
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : row.createdAt,
  };
}

const selectColumns = `workflow_id AS "workflowId", execution_id AS "executionId",
  writer_agent AS "writerAgent", writer_mode AS "writerMode", plan_sha256 AS "planSha256",
  write_scope AS "writeScope", test_files AS "testFiles", failing_tests AS "failingTests",
  evidence, detail, created_at AS "createdAt"`;

export function pgAcceptanceTestStore(pool: Pool): AcceptanceTestStore {
  async function readRun(run: RunKey, planSha256: string): Promise<AcceptanceTestRunRecord | null> {
    const { rows } = await pool.query<AcceptanceTestRow>(
      `SELECT ${selectColumns} FROM acceptance_test_runs WHERE jira_key = $1 AND run = $2 AND plan_sha256 = $3`,
      [run.jiraKey, run.run, planSha256],
    );
    return rows[0] ? rowToRecord(rows[0], run) : null;
  }

  return {
    async saveRun(run, input) {
      const record = normalizeInput(run, input);
      await pool.query(
        `INSERT INTO acceptance_test_runs
          (jira_key, run, plan_sha256, workflow_id, execution_id, writer_agent, writer_mode,
           write_scope, test_files, failing_tests, evidence, detail, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11::jsonb,$12,clock_timestamp())
         ON CONFLICT (jira_key, run, plan_sha256) DO NOTHING`,
        [run.jiraKey, run.run, record.planSha256, run.workflowId, run.executionId, record.writerAgent, record.writerMode,
          JSON.stringify(record.writeScope), JSON.stringify(record.testFiles), JSON.stringify(record.failingTests),
          JSON.stringify(record.evidence), record.detail],
      );
      const stored = await readRun(run, record.planSha256);
      if (!stored) throw new Error(`Failed to read stored acceptance tests for ${run.jiraKey} Run ${run.run}`);
      return stored;
    },
    readRun,
    async readLatestRun(run) {
      const { rows } = await pool.query<AcceptanceTestRow>(
        `SELECT ${selectColumns} FROM acceptance_test_runs WHERE jira_key = $1 AND run = $2
         ORDER BY created_at DESC, plan_sha256 DESC LIMIT 1`,
        [run.jiraKey, run.run],
      );
      return rows[0] ? rowToRecord(rows[0], run) : null;
    },
  };
}

export function inMemoryAcceptanceTestStore(): AcceptanceTestStore {
  const records = new Map<string, AcceptanceTestRunRecord>();
  const key = (run: RunKey, planSha256: string) => `${run.jiraKey}/${run.run}/${planSha256}`;
  return {
    async saveRun(run, input) {
      const record = normalizeInput(run, input);
      const recordKey = key(run, record.planSha256);
      if (!records.has(recordKey)) records.set(recordKey, structuredClone(record));
      const stored = records.get(recordKey);
      if (!stored) throw new Error(`Failed to store acceptance tests for ${run.jiraKey} Run ${run.run}`);
      return structuredClone(stored);
    },
    async readRun(run, planSha256) {
      const record = records.get(key(run, planSha256));
      return record ? structuredClone(record) : null;
    },
    async readLatestRun(run) {
      const matches = [...records.values()]
        .filter((record) => record.jiraKey === run.jiraKey && record.run === run.run)
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.planSha256.localeCompare(left.planSha256));
      return matches[0] ? structuredClone(matches[0]) : null;
    },
  };
}
