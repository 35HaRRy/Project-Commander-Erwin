import { createRunToolPermissionPolicy } from './tool-permission-store';
import { spawn } from 'node:child_process';
import { mkdir, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { ApplicationFailure, Context } from '@temporalio/activity';
import type { Pool } from 'pg';
import type { RunIdentity, SimulatedTaskInput } from './contracts';
import { isProductionMode } from './deployment-security';
import { invokeCredentialBroker } from './credential-broker';
import { restoreWorkspaceCheckpoint, assertWorkspaceClean, pinWorkspaceRevision, invalidateWorkspaceInitialization, readWorkspaceRevision, type WorkspaceCheckpointScope, type WorkspaceRevision } from './workspace-checkpoint';
import { configuredClaudeAuthorization, resolveConfiguredRoleContext, resolveConfiguredTestWriterExecution, roleContractFailure } from './agent-execution';
import { runIsolatedBuild, type CredentialScope, type IsolatedBuildInput, type IsolatedRunArtifact } from './isolated-build';
import { confirmedPrerequisiteFingerprint, isBuildPrerequisiteCandidate, reportedBuildPrerequisite } from './build-prerequisite';
import { buildPrerequisiteHandling, type BuildPrerequisiteContext, type VerificationActivityConfig } from './verification-activities';
import type { ProjectDeliveryResolver } from './project-delivery';
import type { TaskPlanRecord } from './planner-store';
import {
  acceptanceTestWriteScope,
  createSimulatedAcceptanceTestCatalog,
  createTestWriterPrompt,
  writeAcceptanceTestFiles,
} from './test-writer';
import {
  runClaudeCodeTestWriter,
  TestWriterCancelledError,
  throwIfTestWriterCancelled,
  type ClaudeCodeTestWriterResult,
} from './claude-test-writer';
import {
  pgAcceptanceTestStore,
  type AcceptanceTestEvidence,
  type AcceptanceTestStore,
} from './test-writer-store';

export interface AcceptanceTestBuildReport {
  status: 'succeeded' | 'failed' | 'blocked';
  evidence: {
    path: string | null;
    sha256: string | null;
    summary: { testsPassed: number | null; testsFailed: number | null };
  };
  failure: null | { detail: string };
  buildPrerequisiteFingerprint?: string;
}

export type AcceptanceTestBuildRunner = (input: IsolatedBuildInput) => Promise<AcceptanceTestBuildReport>;

export interface TestWriterActivityConfig {
  command?: string;
  accountAlias?: string;
  accountEnvironment?: NodeJS.ProcessEnv;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  repositoryPath?: string;
  workspaceRoot?: string;
  ref?: string;
  environmentFile?: string;
  credentialBrokerCommand?: string;
  projectDelivery?: ProjectDeliveryResolver;
  artifactRegistrar?: (artifact: IsolatedRunArtifact) => Promise<void> | void;
  buildRunner?: AcceptanceTestBuildRunner;
  handleBuildPrerequisite?: VerificationActivityConfig['handleBuildPrerequisite'];
}

export interface TestWriterPlanInput {
  record: TaskPlanRecord;
}

interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

function runGit(cwd: string, args: string[]): Promise<ProcessResult> {
  return new Promise((resolvePromise) => {
    const directory = resolve(cwd);
    const child = spawn('git', ['-c', `safe.directory=${directory}`, '-C', directory, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => resolvePromise({ code: null, stdout, stderr, error }));
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
  });
}

async function pathExists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}

async function gitOutput(cwd: string, args: string[]): Promise<string> {
  const result = await runGit(cwd, args);
  if (result.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr.trim() || result.stdout.trim()}`);
  return result.stdout.trim();
}

export function testWriterWorkspacePath(workspaceRoot: string, jiraKey: string, run: number): string {
  return join(resolve(workspaceRoot), jiraKey, String(run), 'test-writer', 'worktree');
}

export async function prepareTestWriterWorktree(
  repositoryPath: string,
  workspaceRoot: string,
  jiraKey: string,
  run: number,
  ref = 'HEAD',
): Promise<string> {
  const repository = resolve(repositoryPath);
  const worktree = testWriterWorkspacePath(workspaceRoot, jiraKey, run);
  if (await pathExists(worktree)) {
    const [top, common, repositoryCommon, head, expected] = await Promise.all([
      gitOutput(worktree, ['rev-parse', '--show-toplevel']),
      gitOutput(worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
      gitOutput(repository, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
      gitOutput(worktree, ['rev-parse', 'HEAD']),
      gitOutput(repository, ['rev-parse', `${ref}^{commit}`]),
    ]);
    if (resolve(top) !== resolve(worktree) || resolve(common) !== resolve(repositoryCommon) || head !== expected) {
      throw new Error('The existing Test writer workspace is not a matching worktree at the requested revision.');
    }
    return worktree;
  }
  await mkdir(dirname(worktree), { recursive: true });
  await invalidateWorkspaceInitialization(worktree);
  const added = await runGit(repository, ['worktree', 'add', '--force', '--detach', worktree, ref]);
  if (added.code !== 0) {
    throw new Error(`git worktree add failed: ${added.stderr.trim() || added.stdout.trim()}`);
  }
  return worktree;
}

function currentActivityContext(): Context | null {
  try {
    return Context.current();
  } catch {
    return null;
  }
}

function simulatedEvidence(testsFailed: number): AcceptanceTestEvidence {
  return {
    kind: 'simulated',
    status: 'failing',
    path: null,
    sha256: null,
    testsPassed: null,
    testsFailed,
    detail: 'Deterministic simulation records acceptance tests as failing before implementation.',
  };
}

function isolatedEvidence(report: AcceptanceTestBuildReport): AcceptanceTestEvidence {
  const testsFailed = report.evidence.summary.testsFailed ?? 0;
  return {
    kind: 'isolated-build',
    status: 'failing',
    path: report.evidence.path,
    sha256: report.evidence.sha256,
    testsPassed: report.evidence.summary.testsPassed,
    testsFailed,
    detail: report.failure?.detail || 'The isolated Test writer build recorded failing acceptance tests.',
  };
}

function nonRetryable(error: unknown): never {
  if (error instanceof ApplicationFailure) throw error;
  const roleFailure = roleContractFailure(error);
  if (roleFailure) throw roleFailure;
  const message = error instanceof Error ? error.message : String(error);
  throw ApplicationFailure.nonRetryable(`Acceptance test writer failed: ${message}`, 'AcceptanceTestWriterFailed');
}

export function createTestWriterActivities(
  pool: Pool | null,
  config: TestWriterActivityConfig = {},
  store?: AcceptanceTestStore,
) {
  const acceptanceTestStore = store ?? pgAcceptanceTestStore(pool as Pool);
  const buildRunner: AcceptanceTestBuildRunner = config.buildRunner ?? (async (input) => {
    const report = await runIsolatedBuild(input, {
      credentialBroker: config.credentialBrokerCommand
        ? (request) => invokeCredentialBroker(config.credentialBrokerCommand!, request)
        : undefined,
      artifactRegistrar: config.artifactRegistrar,
    });
    return { ...report, buildPrerequisiteFingerprint: reportedBuildPrerequisite(report) };
  });
  return {
    async writeAcceptanceTests(
      run: RunIdentity,
      index: number,
      produced: TestWriterPlanInput,
      task?: SimulatedTaskInput,
      prerequisiteContext?: BuildPrerequisiteContext,
    ) {
      const record = produced.record;
      const existing = await acceptanceTestStore.readRun(run, record.planSha256);
      if (existing?.writerMode === 'simulated') return existing;
      if (!existing && !config.command && !config.accountAlias) {
        const catalog = createSimulatedAcceptanceTestCatalog(run.jiraKey, record.plan);
        return await acceptanceTestStore.saveRun(run, {
          planSha256: record.planSha256,
          writerAgent: 'claude-code',
          writerMode: 'simulated',
          writeScope: [acceptanceTestWriteScope(run.jiraKey)],
          testFiles: catalog.files,
          failingTests: catalog.failingTests,
          evidence: simulatedEvidence(catalog.failingTests.length),
          detail: `Acceptance tests recorded before implementation step ${index}.`,
        });
      }
      const authorize = configuredClaudeAuthorization(pool, run, task);
      // A cached verified workspace does not launch a model. New writes must
      // pass role preflight before resolving delivery or touching the checkout.
      if (!existing) await authorize();
      const roleContext = existing ? undefined : await resolveConfiguredRoleContext(pool, run, 'test-writer', index).catch(error => {
        throw roleContractFailure(error) ?? error;
      });
      const hostEnv = config.accountEnvironment ?? process.env;
      if (!existing && config.accountAlias && !pool) throw ApplicationFailure.nonRetryable('Configured Test writer account requires a database connection.','AcceptanceTestWriterConfigInvalid');
      if (!existing && !config.accountAlias && pool && (isProductionMode(hostEnv) || hostEnv.PC_ERWIN_TEST_UNCONFIGURED_CAPACITY !== 'true')) {
        throw ApplicationFailure.nonRetryable('Explicit verified Test writer account binding is required.','AcceptanceTestWriterConfigInvalid');
      }
      const accountExecution = !existing && config.accountAlias && pool
        ? await resolveConfiguredTestWriterExecution(pool,run,config.accountAlias,hostEnv,task).catch(nonRetryable)
        : undefined;
      const resolvedDelivery = config.projectDelivery
        ? await config.projectDelivery.resolveDelivery(run, {
            operation: 'read',
            expectedRepository: task?.project?.repository,
            repositoryPath: config.repositoryPath,
            workspaceRoot: config.workspaceRoot,
            environmentFile: config.environmentFile,
          })
        : null;
      const repositoryPath = resolvedDelivery?.repositoryPath ?? config.repositoryPath;
      const workspaceRoot = resolvedDelivery?.workspaceRoot ?? config.workspaceRoot;
      const effectiveRef = resolvedDelivery?.ref ?? config.ref;
      const environmentFile = resolvedDelivery?.environmentFile ?? config.environmentFile;
      const credentialScope: CredentialScope | undefined = resolvedDelivery
        ? {
            projectKey: resolvedDelivery.scope.projectKey,
            credentialNamespace: resolvedDelivery.scope.credentialNamespace,
            repository: resolvedDelivery.scope.repository,
          }
        : undefined;
      if (!repositoryPath || !workspaceRoot) {
        throw ApplicationFailure.nonRetryable('ACP acceptance test writing requires repositoryPath and workspaceRoot.', 'AcceptanceTestWriterConfigInvalid');
      }
      const checkpointScope: WorkspaceCheckpointScope = {
        ...run, repository: resolvedDelivery?.scope.repository ?? resolve(repositoryPath),
        planSha256: record.planSha256, step: 'test-writer',
      };
      if (existing) {
        await restoreWorkspaceCheckpoint(repositoryPath, testWriterWorkspacePath(workspaceRoot, run.jiraKey, run.run), checkpointScope, existing.evidence.workspaceRevision);
        return existing;
      }
      const command=accountExecution?.command ?? config.command;
      if (!command) throw new Error('Test writer command is missing.');
      const activity = currentActivityContext();
      const cancellationSignal = activity?.cancellationSignal;
      const heartbeats = setInterval(() => activity?.heartbeat('Acceptance test writing'), 1_000);
      heartbeats.unref();
      let written: ClaudeCodeTestWriterResult | undefined;
      let report: AcceptanceTestBuildReport | undefined;
      let revision: WorkspaceRevision | undefined;
      try {
        const expectedWorktree = testWriterWorkspacePath(workspaceRoot, run.jiraKey, run.run);
        const reused = await pathExists(expectedWorktree);
        const worktree = await prepareTestWriterWorktree(
          repositoryPath,
          workspaceRoot,
          run.jiraKey,
          run.run,
          effectiveRef,
        );
        const head = await gitOutput(worktree, ['rev-parse', 'HEAD']);
        await config.artifactRegistrar?.({
          run: { jiraKey: run.jiraKey, run: run.run },
          artifactType: 'worktree',
          artifactKey: worktree,
          detail: { role: 'test-writer', head, reused },
        });
        await assertWorkspaceClean(worktree, { commitSha: head, treeSha: await gitOutput(worktree, ['rev-parse', 'HEAD^{tree}']) });
        try {
          written = await runClaudeCodeTestWriter({
            command,
            args: accountExecution?.args ?? config.args,
            cwd: worktree,
            env: accountExecution?.env ?? config.env ?? {},
            capacityAccount: accountExecution?.capacityAccount,
            costBillingMode: accountExecution?.costBillingMode,
            jiraKey: run.jiraKey,
            prompt: createTestWriterPrompt(run.jiraKey, record.plan),
            authorize: async () => {
              await authorize();
              await accountExecution?.authorize();
              await resolveConfiguredRoleContext(pool, run, 'test-writer', index);
            },
            ...roleContext,
            toolPermissionPolicy: createRunToolPermissionPolicy(pool, run, index),
            cancellationSignal,
          });
          throwIfTestWriterCancelled(cancellationSignal);
          await writeAcceptanceTestFiles(worktree, run.jiraKey, written.writes);
          await gitOutput(worktree, ['add', '-A', '--', `:(literal)${acceptanceTestWriteScope(run.jiraKey)}`]);
          const staged = await runGit(worktree, ['diff', '--cached', '--quiet', '--']);
          if (staged.code === 1) await gitOutput(worktree, ['commit', '-m', `Checkpoint ${run.jiraKey} acceptance tests`]);
          else if (staged.code !== 0) throw new Error('Could not inspect acceptance test checkpoint.');
          revision = await readWorkspaceRevision(worktree);
          await assertWorkspaceClean(worktree, revision);
          throwIfTestWriterCancelled(cancellationSignal);
        } catch (error) {
          if (error instanceof TestWriterCancelledError) throw error;
          nonRetryable(error);
        }
        const buildInput: IsolatedBuildInput = {
          repositoryPath,
          ref: revision.commitSha,
          jiraKey: run.jiraKey,
          run: run.run,
          role: 'test-writer',
          workspaceRoot,
          environmentFile,
          cleanup: false,
          credentialScope,
        };
        report = await buildRunner(buildInput);
        throwIfTestWriterCancelled(cancellationSignal);
        await assertWorkspaceClean(worktree, revision);
        const prerequisite = buildPrerequisiteHandling(config, prerequisiteContext, run, 'implement', index, cancellationSignal);
        const evidence = (value: AcceptanceTestBuildReport) => ({
          status: value.status,
          testsPassed: value.evidence.summary.testsPassed,
          testsFailed: value.evidence.summary.testsFailed,
          evidencePath: value.evidence.path,
          evidenceSha256: value.evidence.sha256,
          buildPrerequisiteFingerprint: value.buildPrerequisiteFingerprint,
        });
        if (prerequisite.enabled && isBuildPrerequisiteCandidate(evidence(report))) {
          const repeated = await buildRunner(buildInput);
          throwIfTestWriterCancelled(cancellationSignal);
          await assertWorkspaceClean(worktree, revision);
          const fingerprint = confirmedPrerequisiteFingerprint(evidence(report), evidence(repeated));
          if (fingerprint) {
            const detail = await prerequisite.onConfirmed?.(fingerprint)
              ?? 'The isolated Test Writer build prerequisite was reproduced; human resolution is required.';
            throwIfTestWriterCancelled(cancellationSignal);
            throw ApplicationFailure.nonRetryable(detail, 'BuildPrerequisiteBlocked');
          }
          // A genuine failed acceptance test may have appeared after a transient
          // setup fault. The existing positive-failure guard still decides.
          report = repeated;
        }
        if (report.status === 'failed' && (report.evidence.summary.testsFailed ?? 0) > 0) {
          await pinWorkspaceRevision(repositoryPath, worktree, checkpointScope);
        }
      } finally {
        clearInterval(heartbeats);
      }
      if (!written || !report || !revision) {
        throw ApplicationFailure.nonRetryable('Acceptance test writing did not produce build evidence.', 'AcceptanceTestEvidenceMissing');
      }
      const testsFailed = report.evidence.summary.testsFailed ?? 0;
      if (report.status !== 'failed' || testsFailed < 1) {
        throw ApplicationFailure.nonRetryable(
          `Acceptance tests must fail before implementation; isolated build status was ${report.status} with ${testsFailed} failing tests.`,
          'AcceptanceTestsDidNotFail',
        );
      }
      return await acceptanceTestStore.saveRun(run, {
        planSha256: record.planSha256,
        writerAgent: 'claude-code',
        writerMode: 'acp',
        writeScope: [acceptanceTestWriteScope(run.jiraKey)],
        testFiles: written.catalog.files,
        failingTests: written.catalog.failingTests,
        evidence: { ...isolatedEvidence(report), workspaceRevision: revision },
        detail: `Acceptance tests written by the independent Test writer failed before implementation step ${index}.`,
      });
    },
  };
}
