import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, createHmac, randomInt, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { Pool } from 'pg';
import { taskQueue } from './dist/contracts.js';
import { createActivities } from './dist/activities.js';
import { createProjectDeliveryResolver } from './dist/project-delivery.js';
import { decisionStore } from './dist/decision-store.js';
import { createJiraActivities } from './dist/jira-activities.js';
import { jiraRunStore } from './dist/jira-runs.js';
import { createJiraReconciliationActivities } from './dist/jira-reconciliation-activities.js';
import { pgJiraReconciliationStore } from './dist/jira-reconciliation-store.js';
import { pgTaskSchedulerStore } from './dist/task-scheduler-store.js';
import { maintenanceTaskQueue } from './dist/maintenance.js';
import { createBackgroundWorkActivities } from './dist/background-work-activities.js';
import { buildPilotDeliveryEvidence, renderPilotDeliveryReport } from './dist/pilot-delivery-evidence.js';
import { createSlackActivities } from './dist/slack-decision.js';
import { defaultStage1Bundle } from './dist/triage-rules.js';

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') reject(new Error('Unexpected server address'));
      else resolve(address.port);
    });
  });
}

async function waitFor(fn, description, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(250);
  }
  throw new Error(`Timed out waiting for ${description}${lastError ? `: ${lastError}` : ''}`);
}

const root = mkdtempSync(join(tmpdir(), 'erwin-pilot-e2e-'));
const bareRepo = join(root, 'personal-pilot.git');
const seedRepo = join(root, 'personal-pilot-seed');
const workRepo = join(root, 'personal-pilot');
const workspaceRoot = join(root, 'workspaces');
const stateFile = join(root, 'acp-state.json');
const claudeAcpPath = join(root, 'claude-agent-acp');
const codexAcpPath = join(root, 'codex-acp');

mkdirSync(bareRepo, { recursive: true });
mkdirSync(seedRepo, { recursive: true });
mkdirSync(workspaceRoot, { recursive: true });

git(bareRepo, 'init', '--bare', '--initial-branch=main');
git(seedRepo, 'init', '--initial-branch=main');
git(seedRepo, 'config', 'user.name', 'Pilot Operator');
git(seedRepo, 'config', 'user.email', 'operator@pilot.test');
writeFileSync(join(seedRepo, 'package.json'), JSON.stringify({
  name: 'personal-pilot',
  version: '0.1.0',
  type: 'module',
  scripts: { test: 'node --test test/pilot.test.js' },
}, null, 2) + '\n');
mkdirSync(join(seedRepo, 'src'), { recursive: true });
mkdirSync(join(seedRepo, 'test'), { recursive: true });
writeFileSync(join(seedRepo, 'src/pilot.js'), 'export function greetPilot() {\n  return "";\n}\n');
writeFileSync(join(seedRepo, 'test/pilot.test.js'), [
  'import assert from "node:assert/strict";',
  'import { test } from "node:test";',
  'import { greetPilot } from "../src/pilot.js";',
  '',
  'test("placeholder", () => {',
  '  assert.equal(typeof greetPilot, "function");',
  '});',
  '',
].join('\n'));
git(seedRepo, 'add', '.');
git(seedRepo, 'commit', '-m', 'Initial pilot repository');
git(seedRepo, 'remote', 'add', 'origin', bareRepo);
git(seedRepo, 'push', '-u', 'origin', 'main');
const baseSha = git(bareRepo, 'rev-parse', 'refs/heads/main');

git(root, 'clone', bareRepo, workRepo);
git(workRepo, 'config', 'user.name', 'Pilot Operator');
git(workRepo, 'config', 'user.email', 'operator@pilot.test');

writeFileSync(stateFile, JSON.stringify({ reviewRounds: 0, implementRounds: 0 }));

const acpScript = `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';

const role = basename(process.argv[1] ?? '').includes('codex') ? 'codex' : 'claude';
const statePath = ${JSON.stringify(stateFile)};
const pendingHostRequests = new Map();
let nextRequestId = 100;

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\\n');
}
function result(id, value) {
  send({ jsonrpc: '2.0', id, result: value });
}
function rpcError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}
function sessionUpdate(sessionId, update) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
}
function sendHostRequest(sessionId, promptId, method, params, onResponse) {
  const id = nextRequestId++;
  pendingHostRequests.set(id, { sessionId, promptId, onResponse });
  send({ jsonrpc: '2.0', id, method, params: { sessionId, ...params } });
}
function readState() {
  return JSON.parse(readFileSync(statePath, 'utf8'));
}
function writeState(next) {
  writeFileSync(statePath, JSON.stringify(next));
}

const modelList = role === 'codex'
  ? [{ value: 'gpt-5.1-codex', name: 'gpt-5.1-codex' }]
  : [
      { value: 'Opus', name: 'Opus' },
      { value: 'Sonnet', name: 'Sonnet' },
      { value: 'Haiku', name: 'Haiku' },
    ];

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.id !== undefined && !message.method && pendingHostRequests.has(message.id)) {
    const pending = pendingHostRequests.get(message.id);
    pendingHostRequests.delete(message.id);
    pending.onResponse(message);
    return;
  }
  if (message.method === 'initialize') {
    result(message.id, {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: false,
        auth: { status: {}, logout: {} },
        sessionCapabilities: { close: {} },
      },
      agentInfo: { name: 'fake-pilot-' + role, title: 'Fake Pilot ' + role, version: '1.0.0' },
      authMethods: [{ id: 'agent-login', name: 'Log in', type: 'agent' }],
    });
    return;
  }
  if (message.method === 'session/close') {
    result(message.id, {});
    return;
  }
  if (message.method === 'auth/status') {
    result(message.id, {
      state: 'authenticated',
      accounts: [{
        label: role === 'codex' ? 'ChatGPT Plus subscription' : 'Claude Max subscription',
        active: true,
        email: 'pilot-' + role + '@fixture.example',
      }],
    });
    return;
  }
  if (message.method === 'session/new') {
    result(message.id, {
      sessionId: 'pilot-session-' + role,
      configOptions: [{
        id: 'model',
        name: 'model',
        type: 'select',
        currentValue: modelList[0].value,
        options: modelList,
      }],
    });
    return;
  }
  if (message.method === 'session/set_config_option') {
    result(message.id, {
      configOptions: [{
        id: 'model',
        name: 'model',
        type: 'select',
        currentValue: message.params.value,
        options: modelList,
      }],
    });
    return;
  }
  if (message.method === 'session/prompt') {
    const sessionId = message.params.sessionId;
    const promptText = message.params.prompt?.map((part) => part.text ?? '').join('\\n') ?? '';

    if (role === 'codex' && (promptText.includes('independent') || promptText.includes('review') || promptText.includes('diff') || promptText.includes('PR'))) {
      const state = readState();
      state.reviewRounds += 1;
      writeState(state);
      const round = state.reviewRounds;
      sendHostRequest(sessionId, message.id, 'fs/read_text_file', {
        path: process.cwd() + '/src/pilot.js',
      }, (readReply) => {
        const source = readReply.result?.content ?? '';
        const needsFix = round === 1 || !source.includes('trim()');
        const reviewPayload = needsFix
          ? {
              summary: 'Blocking defect found in greetPilot whitespace handling.',
              findings: [{
                severity: 'major',
                location: { path: 'src/pilot.js', line: 2 },
                detail: 'greetPilot must trim whitespace-only names and fall back to Pilot.',
              }],
            }
          : {
              summary: 'Fresh review verified trim() fix and unit test coverage.',
              findings: [],
            };
        sessionUpdate(sessionId, {
          sessionUpdate: 'usage_update',
          used: 120,
          size: 200000,
          cost: { amount: 0.0015, currency: 'USD' },
        });
        sessionUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: JSON.stringify(reviewPayload) },
        });
        result(message.id, { stopReason: 'end_turn' });
      });
      return;
    }

    if (promptText.includes('red TDD phase') || promptText.includes('green TDD phase')) {
      const phase = promptText.includes('red TDD phase') ? 'red' : 'green';
      const isCorrection = promptText.includes('correcting blocking');
      const writes = phase === 'red'
        ? [{
            path: 'test/pilot.test.js',
            content: isCorrection
              ? [
                  'import assert from "node:assert/strict";',
                  'import { test } from "node:test";',
                  'import { greetPilot } from "../src/pilot.js";',
                  '',
                  'test("greetPilot trims names and falls back to Pilot", () => {',
                  '  assert.equal(greetPilot("Erwin"), "Hello, Erwin!");',
                  '  assert.equal(greetPilot("   "), "Hello, Pilot!");',
                  '});',
                  '',
                ].join('\\n')
              : [
                  'import assert from "node:assert/strict";',
                  'import { test } from "node:test";',
                  'import { greetPilot } from "../src/pilot.js";',
                  '',
                  'test("greetPilot returns a greeting", () => {',
                  '  assert.equal(greetPilot("Erwin"), "Hello, Erwin!");',
                  '});',
                  '',
                ].join('\\n'),
          }]
        : [{
            path: 'src/pilot.js',
            content: isCorrection
              ? [
                  'export function greetPilot(name = "Pilot") {',
                  '  const cleaned = String(name).trim() || "Pilot";',
                  '  return "Hello, " + cleaned + "!";',
                  '}',
                  '',
                ].join('\\n')
              : [
                  'export function greetPilot(name = "Pilot") {',
                  '  const cleaned = name || "Pilot";',
                  '  return "Hello, " + cleaned + "!";',
                  '}',
                  '',
                ].join('\\n'),
          }];

      const writeNext = (index) => {
        if (index >= writes.length) {
          sessionUpdate(sessionId, {
            sessionUpdate: 'usage_update',
            used: phase === 'red' ? 80 : 180,
            size: 200000,
            cost: { amount: phase === 'red' ? 0.0008 : 0.0018, currency: 'USD' },
          });
          sessionUpdate(sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: phase + ' phase complete' },
          });
          result(message.id, { stopReason: 'end_turn' });
          return;
        }
        const item = writes[index];
        sendHostRequest(sessionId, message.id, 'fs/write_text_file', {
          path: process.cwd() + '/' + item.path,
          content: item.content,
        }, (reply) => {
          if (reply.error) rpcError(message.id, -32000, reply.error.message);
          else writeNext(index + 1);
        });
      };
      writeNext(0);
      return;
    }

    // Planner prompt vs ACP validation prompt
    if (promptText.includes('spec.md') || promptText.includes('plan.md') || promptText.includes('subtasks')) {
      const planPayload = {
        specification: [
          '# Personal Pilot Greeting Helper',
          '',
          '## Goal',
          'Implement greetPilot helper for the personal-pilot slice.',
          '',
          '## Scope',
          'Update src/pilot.js and test/pilot.test.js.',
          '',
          '## Verification',
          'Run node --test test/pilot.test.js.',
        ].join('\\n'),
        acceptanceCriteria: [
          'Export greetPilot() returning a non-empty greeting.',
          'Cover greetPilot() with a unit test.',
        ],
        subtasks: [{
          id: 'pilot-greeting',
          files: ['src/pilot.js', 'test/pilot.test.js'],
        }],
        intendedFiles: ['src/pilot.js', 'test/pilot.test.js'],
      };
      sessionUpdate(sessionId, {
        sessionUpdate: 'usage_update',
        used: 90,
        size: 200000,
        cost: { amount: 0.0009, currency: 'USD' },
      });
      sessionUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: JSON.stringify(planPayload) },
      });
      result(message.id, { stopReason: 'end_turn' });
      return;
    }

    sessionUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Validation response' },
    });
    sessionUpdate(sessionId, {
      sessionUpdate: 'usage_update',
      used: 64,
      size: 200000,
      cost: { amount: 0.0005, currency: 'USD' },
    });
    sessionUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'call-1', status: 'pending' });
    sendHostRequest(sessionId, message.id, 'session/request_permission', {
      toolCall: { toolCallId: 'call-1', title: 'Read workspace status' },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ],
    }, () => {
      sessionUpdate(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed' });
      result(message.id, { stopReason: 'end_turn' });
    });
  }
});
`;
writeFileSync(claudeAcpPath, acpScript);
writeFileSync(codexAcpPath, acpScript);
chmodSync(claudeAcpPath, 0o755);
chmodSync(codexAcpPath, 0o755);

// Unique project key per test run so database state never collides with other tests
const suffix = randomInt(100, 999);
const projectKey = `PLT${suffix}`;
const jiraKey = `${projectKey}-24`;
const runNumber = 1;
const runField = 'customfield_10001';
const stepField = 'customfield_10002';
const webhookSecret = 'synthetic-pilot-jira-secret';
const slackSigningSecret = 'synthetic-pilot-slack-secret';
const slackTeamId = 'T0PILOT24';
const slackSupervisorId = 'U0PILOTOP';
const githubOwner = 'pilot-owner';
const githubRepo = 'personal-pilot';

// --- Fake Jira server ---
const skillClarityGap = process.env.ROLE_SKILL_CLARITY_GAP === '1';
const jiraState = {
  status: 'Ready',
  step: '',
  run: runNumber,
  labels: ['pilot'],
  summary: 'Add pilot health greeting helper',
  description: [
    'Add a small greeting helper for the personal pilot repository.',
    '',
    ...(skillClarityGap ? [] : ['## Acceptance criteria',
      '- Export greetPilot() returning a non-empty greeting.',
      '- Cover greetPilot() with a unit test.']),
  ].join('\n'),
  transitions: [],
  remoteLinks: [],
  comments: [],
};

const jiraServer = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const bodyText = await readBody(req);
  const body = bodyText ? JSON.parse(bodyText) : undefined;
  const issuePath = `/rest/api/3/issue/${encodeURIComponent(jiraKey)}`;

  if (req.method === 'GET' && (url.pathname === issuePath || url.pathname === '/rest/api/3/search/jql')) {
    const issue = {
      key: jiraKey,
      fields: {
        project: { key: projectKey },
        status: { name: jiraState.status },
        labels: jiraState.labels,
        summary: jiraState.summary,
        description: jiraState.description,
        [runField]: jiraState.run,
        [stepField]: jiraState.step,
      },
    };
    res.writeHead(200, { 'content-type': 'application/json' });
    if (url.pathname === '/rest/api/3/search/jql') {
      // A scheduled reconciliation can fire at a real quarter-hour boundary
      // while this pilot is running. Model the two legitimate exact queries;
      // continue to reject any foreign Project/Task scope instead of crashing
      // on a valid project-wide reconciliation.
      const taskQuery = `project = "${projectKey}" AND key = "${jiraKey}"`;
      const projectQuery = `project = "${projectKey}" ORDER BY updated DESC`;
      assert.ok([taskQuery, `${taskQuery} ORDER BY updated DESC`, projectQuery].includes(url.searchParams.get('jql') ?? ''), 'unexpected Jira search scope');
      res.end(JSON.stringify({ issues: [issue], isLast: true }));
    } else {
      res.end(JSON.stringify(issue));
    }
    return;
  }
  if (req.method === 'GET' && url.pathname === `${issuePath}/transitions`) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      transitions: [
        { id: '21', name: 'In Progress', to: { name: 'In Progress' } },
        { id: '31', name: 'Done', to: { name: 'Done' } },
        { id: '41', name: 'Failed', to: { name: 'Failed' } },
      ],
    }));
    return;
  }
  if (req.method === 'POST' && url.pathname === `${issuePath}/transitions`) {
    const id = body?.transition?.id;
    const next = id === '21' ? 'In Progress' : id === '31' ? 'Done' : id === '41' ? 'Failed' : jiraState.status;
    jiraState.transitions.push({ from: jiraState.status, to: next });
    jiraState.status = next;
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.method === 'PUT' && url.pathname === issuePath) {
    if (body?.fields?.[stepField] !== undefined) jiraState.step = String(body.fields[stepField]);
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.method === 'POST' && url.pathname === `${issuePath}/remotelink`) {
    jiraState.remoteLinks.push(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: jiraState.remoteLinks.length }));
    return;
  }
  if (req.method === 'GET' && url.pathname === `${issuePath}/comment`) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ total: jiraState.comments.length, comments: jiraState.comments }));
    return;
  }
  if (req.method === 'POST' && url.pathname === `${issuePath}/comment`) {
    const entry = { id: String(jiraState.comments.length + 1), body: body?.body, properties: body?.properties ?? [] };
    jiraState.comments.push(entry);
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify(entry));
    return;
  }
  if (req.method === 'PUT' && url.pathname.startsWith(`${issuePath}/comment/`)) {
    const id = decodeURIComponent(url.pathname.slice(`${issuePath}/comment/`.length));
    const existing = jiraState.comments.find((c) => c.id === id);
    if (existing) {
      existing.body = body?.body;
      existing.properties = body?.properties ?? existing.properties;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(existing ?? { id }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: `Unhandled Jira route ${req.method} ${url.pathname}` }));
});

// --- Fake GitHub personal pilot repository server ---
const githubState = {
  pullRequests: [],
  mergeCommitSha: null,
  prComments: [],
  headShasSeen: [],
  assignmentApprovalMarker: '',
  assignmentApprovalContent: '',
};

function currentBranchSha(branch) {
  try {
    return git(bareRepo, 'rev-parse', `refs/heads/${branch}`);
  } catch {
    return baseSha;
  }
}

const githubServer = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const bodyText = await readBody(req);
  const body = bodyText ? JSON.parse(bodyText) : undefined;
  const repoPrefix = `/repos/${githubOwner}/${githubRepo}`;

  if (req.method === 'POST' && (url.pathname === '/graphql' || url.pathname === '/api/graphql')) {
    const query = String(body?.query ?? '');
    if (query.includes('pullRequest(number:')) {
      const prNum = Number(body?.variables?.number ?? 1);
      const pr = githubState.pullRequests.find((item) => item.number === prNum);
      if (!pr) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: { repository: { pullRequest: null } } }));
        return;
      }
      const headSha = currentBranchSha(pr.head.ref);
      pr.head.sha = headSha;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              id: pr.node_id,
              number: pr.number,
              state: pr.merged ? 'MERGED' : 'OPEN',
              merged: pr.merged,
              mergedAt: pr.merged_at ?? null,
              mergeCommit: pr.merge_commit_sha ? { oid: pr.merge_commit_sha } : null,
              headRefOid: headSha,
              baseRefOid: currentBranchSha('main'),
              baseRefName: pr.base.ref,
              isInMergeQueue: false,
              mergeQueueEntry: null,
            },
          },
        },
      }));
      return;
    }
    // User-owned personal pilot repo has no native GitHub Merge Queue -> triggers ADR-0012 serialized fallback
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: { repository: { mergeQueue: null } } }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/repos/35HaRRy/Project-Commander-Erwin/pulls/1') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      number: 1,
      state: 'open',
      merged: false,
      html_url: 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/1',
      title: 'Pilot assignment approval',
      body: githubState.assignmentApprovalMarker,
      user: { login: 'pilot-author', type: 'User' },
      head: { sha: baseSha },
      base: { ref: 'master' },
    }));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/repos/35HaRRy/Project-Commander-Erwin/pulls/1/reviews') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify([{
      id: 1,
      state: 'APPROVED',
      submitted_at: '2026-12-20T00:00:00.000Z',
      commit_id: baseSha,
      user: { login: 'pilot-owner', type: 'User' },
      body: githubState.assignmentApprovalMarker,
    }]));
    return;
  }
  if (req.method === 'GET' && url.pathname.startsWith('/repos/35HaRRy/Project-Commander-Erwin/contents/')) {
    const filePath = decodeURIComponent(url.pathname.slice('/repos/35HaRRy/Project-Commander-Erwin/contents/'.length));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      type: 'file',
      encoding: 'base64',
      path: filePath,
      content: Buffer.from(githubState.assignmentApprovalContent, 'utf8').toString('base64'),
      html_url: `https://github.com/35HaRRy/Project-Commander-Erwin/blob/${baseSha}/${filePath}`,
    }));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/repos/35HaRRy/Project-Commander-Erwin/issues/1/comments') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify([]));
    return;
  }

  if (req.method === 'GET' && url.pathname === repoPrefix) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      full_name: `${githubOwner}/${githubRepo}`,
      default_branch: 'main',
      private: false,
      visibility: 'public',
      permissions: { push: true },
      owner: { login: githubOwner, type: 'User' },
    }));
    return;
  }
  if (req.method === 'GET' && url.pathname === `${repoPrefix}/branches/main`) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      name: 'main',
      protected: true,
      commit: { sha: baseSha },
    }));
    return;
  }
  if (req.method === 'GET' && url.pathname === `${repoPrefix}/rules/branches/main`) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify([{
      type: 'required_status_checks',
      parameters: {
        strict_required_status_checks_policy: true,
        required_status_checks: [{ context: 'test', integration_id: 1 }],
      },
    }]));
    return;
  }
  if (req.method === 'GET' && url.pathname === `${repoPrefix}/branches/main/protection/required_status_checks`) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      strict: true,
      checks: [{ context: 'test', app_id: 1 }],
    }));
    return;
  }
  if (req.method === 'GET' && url.pathname === `${repoPrefix}/pulls`) {
    const headParam = url.searchParams.get('head') ?? '';
    const branch = headParam.includes(':') ? headParam.split(':')[1] : headParam;
    const matches = githubState.pullRequests
      .filter((pr) => (!branch || pr.head.ref === branch) && pr.state === 'open')
      .map((pr) => ({
        ...pr,
        head: { ...pr.head, sha: currentBranchSha(pr.head.ref) },
      }));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(matches));
    return;
  }
  if (req.method === 'POST' && url.pathname === `${repoPrefix}/pulls`) {
    const number = githubState.pullRequests.length + 1;
    const sha = currentBranchSha(body.head);
    if (!githubState.headShasSeen.includes(sha)) githubState.headShasSeen.push(sha);
    const pr = {
      number,
      node_id: `PR_kwDOPilot${number}`,
      title: body.title,
      body: body.body ?? '',
      state: 'open',
      merged: false,
      mergeable: true,
      mergeable_state: 'clean',
      merge_commit_sha: null,
      html_url: `https://github.com/${githubOwner}/${githubRepo}/pull/${number}`,
      head: { ref: body.head, sha },
      base: { ref: body.base ?? 'main', sha: baseSha },
    };
    githubState.pullRequests.push(pr);
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify(pr));
    return;
  }
  const prMatch = /^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)$/.exec(url.pathname);
  if (req.method === 'GET' && prMatch) {
    const pr = githubState.pullRequests.find((item) => item.number === Number(prMatch[1]));
    if (!pr) {
      res.writeHead(404);
      res.end();
      return;
    }
    const sha = currentBranchSha(pr.head.ref);
    if (!githubState.headShasSeen.includes(sha)) githubState.headShasSeen.push(sha);
    pr.head.sha = sha;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(pr));
    return;
  }
  const prFilesMatch = /^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/files$/.exec(url.pathname);
  if (req.method === 'GET' && prFilesMatch) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify([
      { filename: 'src/pilot.js', status: 'modified', additions: 4, deletions: 1, changes: 5 },
      { filename: 'test/pilot.test.js', status: 'modified', additions: 6, deletions: 1, changes: 7 },
    ]));
    return;
  }
  const prMergeMatch = /^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/merge$/.exec(url.pathname);
  if (req.method === 'PUT' && prMergeMatch) {
    const pr = githubState.pullRequests.find((item) => item.number === Number(prMergeMatch[1]));
    if (!pr) {
      res.writeHead(404);
      res.end();
      return;
    }
    const liveSha = currentBranchSha(pr.head.ref);
    if (body?.sha && body.sha !== liveSha) {
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: `Head branch was modified (${body.sha} !== ${liveSha})` }));
      return;
    }
    pr.merged = true;
    pr.state = 'closed';
    pr.merged_at = new Date().toISOString();
    pr.merge_commit_sha = liveSha;
    githubState.mergeCommitSha = liveSha;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ sha: liveSha, merged: true, message: 'Pull Request successfully merged' }));
    return;
  }
  const checkRunsMatch = /^\/repos\/[^/]+\/[^/]+\/commits\/([^/]+)\/check-runs$/.exec(url.pathname);
  if (req.method === 'GET' && checkRunsMatch) {
    const sha = checkRunsMatch[1];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      total_count: 1,
      check_runs: [{
        id: 1001,
        name: 'test',
        head_sha: sha,
        status: 'completed',
        conclusion: 'success',
        html_url: `https://github.com/${githubOwner}/${githubRepo}/runs/1001`,
        app: { id: 1 },
      }],
    }));
    return;
  }
  const statusesMatch = /^\/repos\/[^/]+\/[^/]+\/commits\/([^/]+)\/statuses$/.exec(url.pathname);
  if (req.method === 'GET' && statusesMatch) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify([]));
    return;
  }
  const statusMatch = /^\/repos\/[^/]+\/[^/]+\/commits\/([^/]+)\/status$/.exec(url.pathname);
  if (req.method === 'GET' && statusMatch) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ state: 'success', statuses: [] }));
    return;
  }
  const commitMatch = /^\/repos\/[^/]+\/[^/]+\/commits\/([^/]+)$/.exec(url.pathname);
  if (req.method === 'GET' && commitMatch) {
    const sha = commitMatch[1];
    let parents = [{ sha: baseSha }];
    try {
      const parentLine = git(bareRepo, 'rev-list', '--parents', '-n', '1', sha);
      const parts = parentLine.split(/\s+/).slice(1).filter(Boolean);
      if (parts.length > 0) parents = parts.map((p) => ({ sha: p }));
    } catch {
      // keep baseSha fallback
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ sha, parents }));
    return;
  }
  if (req.method === 'GET' && url.pathname === `${repoPrefix}/deployments`) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify([]));
    return;
  }
  if (req.method === 'POST' && url.pathname === `${repoPrefix}/merges`) {
    res.writeHead(204);
    res.end();
    return;
  }
  const commentsMatch = /^\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments$/.exec(url.pathname);
  if (req.method === 'POST' && commentsMatch) {
    githubState.prComments.push(body);
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: githubState.prComments.length, html_url: `https://github.com/${githubOwner}/${githubRepo}/pull/${commentsMatch[1]}#issuecomment-${githubState.prComments.length}` }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: `Unhandled GitHub route ${req.method} ${url.pathname}` }));
});

// --- Fake Slack webhook receiver ---
const slackNotifications = [];
const slackServer = createServer(async (req, res) => {
  const bodyText = await readBody(req);
  slackNotifications.push(bodyText ? JSON.parse(bodyText) : {});
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
});

const jiraPort = await listen(jiraServer);
const githubPort = await listen(githubServer);
const slackPort = await listen(slackServer);
const jiraBaseUrl = `http://127.0.0.1:${jiraPort}`;
const githubApiUrl = `http://127.0.0.1:${githubPort}`;
const slackWebhookUrl = `http://127.0.0.1:${slackPort}/slack/decisions`;

const apiPort = 3000;
const apiBaseUrl = `http://127.0.0.1:${apiPort}`;

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const maintenancePool = new Pool({ connectionString: 'postgresql://maintenance_writer:local-maintenance-writer@postgres:5432/erwin' });
const address = process.env.TEMPORAL_ADDRESS;
const nativeConnection = await NativeConnection.connect({ address });
const connection = await Connection.connect({ address });
const temporal = new Client({ connection });

process.env.PC_ERWIN_ALLOWED_ADAPTER_DIRS = root;
process.env.PC_ERWIN_ALLOWED_WORKSPACES = root;
process.env.PC_ERWIN_ALLOWED_CONFIG_HOMES = root;

const pilotServiceToken = 'pilot-e2e-token';
const _rawFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith(apiBaseUrl)) {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has('authorization') && !headers.has('cookie')) {
      headers.set('authorization', `Bearer ${pilotServiceToken}`);
    }
    return _rawFetch(input, { ...init, headers });
  }
  return _rawFetch(input, init);
};
const apiProc = spawn(process.execPath, ['dist/api.js'], {
  env: {
    ...process.env,
    DATABASE_URL: 'postgresql://control_writer:local-control-writer@postgres:5432/erwin',
    AGENT_ASSIGNMENT_GITHUB_API_URL: githubApiUrl,
    AGENT_ASSIGNMENT_GITHUB_TOKEN: 'local-fixture-token',
    AGENT_ASSIGNMENT_GITHUB_REPOSITORY: '35HaRRy/Project-Commander-Erwin',
    PORT: String(apiPort),
    HOST: '127.0.0.1',
    JIRA_WEBHOOK_SECRET: webhookSecret,
    JIRA_RUN_FIELD: runField,
    SLACK_SIGNING_SECRET: slackSigningSecret,
    SLACK_TEAM_ID: slackTeamId,
    SLACK_SUPERVISOR_ID: slackSupervisorId,
    ERWIN_SERVICE_TOKENS: JSON.stringify([{
      id: 'pilot-e2e',
      name: 'pilot-e2e',
      token: pilotServiceToken,
      role: 'owner',
      scopes: ['api:read', 'api:write', 'control:kill-switch', 'auth:admin'],
      projectKeys: null,
    }]),
    ERWIN_PREAUTHORIZED_USERS: JSON.stringify([{
      email: 'pilot-supervisor@example.test',
      displayName: 'Pilot Supervisor',
      globalRole: 'owner',
      slackTeamId,
      slackUserId: slackSupervisorId,
    }]),
    PC_ERWIN_PUBLIC_API_URL: apiBaseUrl,
    DASHBOARD_DIST_DIR: '/app/dashboard/dist',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let apiLogs = '';
apiProc.stdout.on('data', (chunk) => { apiLogs += chunk.toString(); });
apiProc.stderr.on('data', (chunk) => { apiLogs += chunk.toString(); });

let worker;
let workerPromise;
let maintenanceWorker;
let maintenancePromise;
try {
  await waitFor(async () => {
    const res = await fetch(`${apiBaseUrl}/health`);
    return res.ok;
  }, 'local API health');

  // Connect synthetic claude-code and codex accounts pointing at fake-pilot-acp.mjs
  const claudeAlias = `pilot-e2e-claude-${suffix}@example.test`;
  // Synthetic local pilot session; application mutations never trust an actor string or service token.
  const subscriptionPrincipal='pilot-subscription-owner-'+suffix;
  const subscriptionEmail=subscriptionPrincipal+'@example.test';
  const token=randomUUID()+randomUUID(),csrf=randomUUID()+randomUUID();
  const controlPool=new Pool({connectionString:'postgresql://control_writer:local-control-writer@postgres:5432/erwin'});
  try {
    await controlPool.query('INSERT INTO auth_users(user_id,email,display_name,global_role) VALUES($1,$2,$3,$4)',[subscriptionPrincipal,subscriptionEmail,'Synthetic pilot owner','owner']);
    await controlPool.query(`INSERT INTO auth_sessions(session_id,token_hash,csrf_token,user_id,provider,expires_at) VALUES($1,$2,$3,$4,'github',clock_timestamp()+interval '12 hours')`,[randomUUID(),createHash('sha256').update(token).digest('hex'),csrf,subscriptionPrincipal]);
  }finally{await controlPool.end();}
  const subscriptionHeaders={'content-type':'application/json',cookie:`erwin_session=${token}`,origin:apiBaseUrl,'x-csrf-token':csrf};
  const codexAlias = `pilot-e2e-codex-${suffix}@example.test`;
  for (const [provider, alias, commandPath] of [
    ['claude-code', claudeAlias, claudeAcpPath],
    ['codex', codexAlias, codexAcpPath],
  ]) {
    const resp = await fetch(`${apiBaseUrl}/subscription-accounts`, {
      method: 'POST',
      headers: subscriptionHeaders,
      body: JSON.stringify({
        provider,
        accountAlias: alias,
        actor: 'pilot-e2e@example.test',
        command: commandPath,
        args: [],
        workspace: workRepo,
        configHome: join(root, `config-${provider}`),
        billing: {
          choice: 'subscription',
          subscriptionAutomation: {
            confirmed: true,
            confirmedAt: '2026-12-20T00:00:00.000Z',
            reference: 'Pilot E2E synthetic fixture',
          },
        },
      }),
    });
    const createdText = await resp.text();
    assert.equal(resp.status, 201, `connect ${provider}: ${createdText}`);
    const createdBody = JSON.parse(createdText);
    assert.equal(createdBody.connectionState, 'available', `account ${provider} not available: ${createdText}`);
    const granted=await fetch(`${apiBaseUrl}/subscription-accounts/${createdBody.accountId}/grant`,{method:'POST',headers:subscriptionHeaders,body:JSON.stringify({mode:'selected-projects',projectKeys:[projectKey],expectedRevision:createdBody.projectAccess.revision})});
    assert.equal(granted.status,200);
  }

  // Pin project-scoped assignments for this unique pilot project key
  const changeResp = await fetch(`${apiBaseUrl}/agent-assignment-changes`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      actor: 'pilot-e2e@example.test',
      scopeType: 'project',
      projectKey,
      project: {
        confidential: false,
        permittedProviders: ['anthropic', 'openai'],
      },
      assignments: {
        planner: { agent: 'claude-code', model: 'Opus', accountAlias: claudeAlias },
        implementer: { agent: 'claude-code', model: 'Sonnet', accountAlias: claudeAlias },
        reviewer: { agent: 'codex', model: 'gpt-5.1-codex', accountAlias: codexAlias },
      },
      pullRequest: {
        number: 1,
        url: 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/1',
      },
      summary: 'Synthetic pilot E2E project assignments',
    }),
  });
  const changeText = await changeResp.text();
  assert.equal(changeResp.status, 201, `create assignment change: ${changeText}`);
  const changeBody = JSON.parse(changeText);
  githubState.assignmentApprovalMarker = changeBody.approvalMarker;
  githubState.assignmentApprovalContent = changeBody.approvalArtifact?.content ?? changeBody.approvalMarker;
  const activateResp = await fetch(`${apiBaseUrl}/agent-assignment-changes/${encodeURIComponent(changeBody.versionId)}/activate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      actor: 'pilot-e2e@example.test',
      approvedBy: 'pilot-owner',
      approvedAt: '2026-12-20T00:00:00.000Z',
      pullRequest: {
        number: 1,
        url: 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/1',
      },
    }),
  });
  const activateText = await activateResp.text();
  assert.equal(activateResp.status, 200, `activate assignment change: ${activateText}`);

  const githubConfig = {
    repository: `${githubOwner}/${githubRepo}`,
    baseBranch: 'main',
    apiUrl: githubApiUrl,
    token: 'synthetic-github-token',
    pushRemote: 'origin',
  };

  const pilotCredentialNamespace = `ns-${projectKey.toLowerCase()}`;
  const pilotProjectDelivery = createProjectDeliveryResolver({
    readRecords: async () => [{
      projectKey,
      repository: githubConfig.repository,
      status: 'ready',
      intakeEnabled: true,
      workspaceRoot,
      credentialNamespace: pilotCredentialNamespace,
      onboardingPr: null,
      readiness: { canAcceptWork: true },
      offboarding: null,
      settings: {
        repository: githubConfig.repository,
        jira: { baseUrl: jiraBaseUrl, projectKey },
        confidential: false,
        permittedProviders: ['anthropic', 'openai'],
        budget: { monthlyUsd: 100, perTaskUsd: 10 },
        deploy: { enabled: false, target: null },
        operations: {
          workspaceRoot,
          credentialNamespace: pilotCredentialNamespace,
          repositoryPath: workRepo,
          baseBranch: 'main',
          apiUrl: githubApiUrl,
          pushRemote: 'origin',
        },
      },
    }],
    projectTokens: { [pilotCredentialNamespace]: githubConfig.token },
  });

  const jiraActivities = createJiraActivities(
    {
      runField,
      stepField,
      temporalUi: 'http://localhost:8233',
      authorization: 'Basic synthetic-jira-token',
    },
    jiraRunStore(pool),
    async () => ({
      version: 1,
      readiness: { canAcceptWork: true },
      project: { jira: { baseUrl: jiraBaseUrl, projectKey } },
    }),
  );

  const activities = {
    ...createActivities(
      pool,
      () => defaultStage1Bundle(),
      { command: claudeAcpPath, args: [], cwd: workRepo },
      {
        command: claudeAcpPath,
        args: [],
        repositoryPath: workRepo,
        workspaceRoot,
        ref: 'main',
        github: githubConfig,
        projectDelivery: pilotProjectDelivery,
        evidenceBaseUrl: apiBaseUrl,
        reviewerCommand: codexAcpPath,
        reviewerArgs: [],
        requiredVerificationChecks: [{ name: 'test', appId: 1 }],
        verificationPollIntervalMs: 50,
        verificationRunner: async (phase, workspace) => {
          let output, status;
          try {
            output = execFileSync('node', ['--test', 'test/pilot.test.js'], {
              cwd: workspace, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
            });
            status = 'succeeded';
          } catch (error) {
            output = String(error?.stdout ?? '') + '\n' + String(error?.stderr ?? '');
            status = 'failed';
          }
          // Keep the observed test evidence outside the tracked worktree.
          const evidencePath = join(root, `verification-${phase}-${randomUUID()}.txt`);
          writeFileSync(evidencePath, output);
          const evidenceSha256 = createHash('sha256').update(output).digest('hex');
          const count = key => {
            const match = new RegExp(`(?:^|\\n)\\s*(?:#|ℹ)\\s*${key}\\s+(\\d+)\\s*(?=\\n|$)`).exec(output);
            return match ? Number(match[1]) : null;
          };
          return { status, evidencePath, evidenceSha256,
            testsPassed: count('pass'), testsFailed: count('fail'),
            detail: output.trim().slice(0, 500) || 'test output unavailable' };

        },
      },
      {},
      {},
      {
        github: githubConfig,
        projectDelivery: pilotProjectDelivery,
        evidenceBaseUrl: apiBaseUrl,
        jira: {
          baseUrl: jiraBaseUrl,
          projectKey,
          authorization: 'Basic synthetic-jira-token',
          runField,
          stepField,
        },
      },
    ),
    ...jiraActivities,
    ...createSlackActivities({
      url: slackWebhookUrl,
      token: 'synthetic-slack-token',
    }),
    ...decisionStore(pool),
  };

  worker = await Worker.create({
    connection: nativeConnection,
    taskQueue,
    workflowsPath: '/app/dist/workflows.js',
    activities,
  });
  workerPromise = worker.run();

  // Run the same maintenance allocation activity and scheduler used in production.
  // The isolated test pilot has an explicitly numbered Task and no lifecycle row;
  // no production Jira requests or credentials are involved.
  const reconcileStore = pgJiraReconciliationStore(maintenancePool);
  const reconcileActivities = createJiraReconciliationActivities({
    config: { runField, stepField, temporalUi: 'http://localhost:8233', authorization: 'Basic synthetic-jira-token' },
    store: {
      ...reconcileStore,
      listManagedProjects: async () => [{ projectKey, baseUrl: jiraBaseUrl, cloudId: null, ready: true, legacy: true }],
    },
    temporal,
    schedulerStore: pgTaskSchedulerStore(maintenancePool),
  });
  maintenanceWorker = await Worker.create({
    connection: nativeConnection,
    taskQueue: maintenanceTaskQueue,
    workflowsPath: '/app/dist/maintenance-workflows.js',
    activities: {
      ...createBackgroundWorkActivities({ pool: maintenancePool, temporal,
        env: { ...process.env, PC_ERWIN_PUBLIC_API_URL: apiBaseUrl, SLACK_SUPERVISOR_ID: slackSupervisorId } }),
      reconcileJiraWithTemporal: reconcileActivities.reconcileJiraWithTemporal,
    },
  });
  maintenancePromise = maintenanceWorker.run();

  // 1. Send signed Jira webhook for Ready transition
  const jiraPayload = JSON.stringify({
    webhookEvent: 'jira:issue_updated',
    issue: {
      key: jiraKey,
      fields: {
        project: { key: projectKey },
        status: { name: 'Ready' },
        labels: jiraState.labels,
        [runField]: runNumber,
      },
    },
    changelog: {
      items: [{ field: 'status', fromString: 'Backlog', toString: 'Ready' }],
    },
  });
  const signJira = (raw) => `sha256=${createHmac('sha256', webhookSecret).update(raw).digest('hex')}`;

  const firstWebhook = await fetch(`${apiBaseUrl}/webhooks/jira`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-signature': signJira(jiraPayload) },
    body: jiraPayload,
  });
  assert.equal(firstWebhook.status, 202, `first Jira webhook failed: ${await firstWebhook.text()}`);

  // 2. Send duplicate signed Jira delivery — must NOT create a second Run, PR, or decision
  const duplicateWebhook = await fetch(`${apiBaseUrl}/webhooks/jira`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-signature': signJira(jiraPayload) },
    body: jiraPayload,
  });
  assert.equal(duplicateWebhook.status, 202, `duplicate Jira webhook failed: ${await duplicateWebhook.text()}`);
  assert.equal(duplicateWebhook.headers.get('x-erwin-webhook-replay'), 'true');
  const allocationHandle = temporal.workflow.getHandle(`jira-intake/${jiraKey}`);
  const allocation = await allocationHandle.result();
  const allocationRunId = (await allocationHandle.describe()).runId;
  assert.equal(allocation.status, 'succeeded');
  const scheduled = await pgTaskSchedulerStore(maintenancePool).listTasks();
  assert.deepEqual(scheduled.filter(task => task.jiraKey === jiraKey).map(task => task.run), [runNumber]);

  // 3. Wait until the working pair queue shows the pending pr-approval decision AFTER correction & fresh review
  const dashboardHeaders = {
    origin: apiBaseUrl,
    referer: `${apiBaseUrl}/dashboard/`,
  };
  if (skillClarityGap) {
    const pendingClarity = await waitFor(async () => {
      const res = await fetch(`${apiBaseUrl}/api/dashboard/queue?project=${encodeURIComponent(projectKey)}`, { headers: dashboardHeaders });
      const items = res.ok ? (await res.json()).items ?? [] : [];
      return items.find(item => item.jiraKey === jiraKey && item.run === runNumber && item.gate === 'clarity-gate') ?? null;
    }, 'explicit missing-criteria clarity gate', 60_000);
    const configResp = await fetch(`${apiBaseUrl}/api/dashboard/config`, { headers: dashboardHeaders });
    assert.equal(configResp.status, 200);
    const config = await configResp.json();
    const response = await fetch(`${apiBaseUrl}/api/dashboard/decisions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json',
        ...(config.decisionToken ? { 'x-dashboard-token': config.decisionToken } : {}), ...dashboardHeaders },
      body: JSON.stringify({ jiraKey, run: runNumber, executionId: pendingClarity.executionId,
        gate: 'clarity-gate', revision: pendingClarity.revision, decisionRound: pendingClarity.decisionRound,
        action: 'grill', actor: config.supervisor ?? 'U01PILOTSUP',
        reason: 'Export greetPilot returning a non-empty greeting and cover it with a unit test.' }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    assert.equal(JSON.parse(text).status, 'accepted');
  }
  const pendingDecision = await waitFor(async () => {
    const res = await fetch(`${apiBaseUrl}/api/dashboard/queue?project=${encodeURIComponent(projectKey)}`, {
      headers: dashboardHeaders,
    });
    if (!res.ok) return null;
    const data = await res.json();
    const match = (data.items ?? []).find((item) => item.jiraKey === jiraKey && item.run === runNumber && item.gate === 'pr-approval');
    return match ?? null;
  }, 'pending pr-approval decision on dashboard working pair', 90_000);

  const approvedHeadSha = pendingDecision.revision;
  assert.ok(approvedHeadSha && approvedHeadSha.length >= 7, 'PR approval revision must be the reviewed head SHA');

  // Verify working pair HTML shell & Task detail endpoint while design comparison is pending
  const dashboardHtml = await fetch(`${apiBaseUrl}/dashboard/`);
  assert.equal(dashboardHtml.status, 200);
  assert.match(await dashboardHtml.text(), /<!doctype html>|<div id="root"/i);
  const runDetailResp = await fetch(`${apiBaseUrl}/api/dashboard/tasks/${encodeURIComponent(jiraKey)}/${runNumber}`, {
    headers: dashboardHeaders,
  });
  assert.equal(runDetailResp.status, 200);
  const runDetail = await runDetailResp.json();
  assert.equal(runDetail.jiraKey, jiraKey);
  if (skillClarityGap) {
    const savedPlan = await fetch(`${apiBaseUrl}/runs/${encodeURIComponent(jiraKey)}/${runNumber}/plan`);
    assert.equal(savedPlan.status, 200);
    const plan = await savedPlan.json();
    assert.equal(plan.clarity.action, 'grill');
    assert.equal(plan.clarity.status, 'missing-information');
  }
  assert.equal(runDetail.verification?.status, 'verified', 'Task detail must confirm CI passed');
  assert.equal(runDetail.independentReview?.status, 'approved', 'Task detail must confirm fresh independent review passed');

  // Verify correction + fresh review happened before PR approval
  const reviewResp = await fetch(`${apiBaseUrl}/runs/${encodeURIComponent(jiraKey)}/${runNumber}/independent-review`);
  assert.equal(reviewResp.status, 200);
  const reviewRecord = await reviewResp.json();
  assert.equal(reviewRecord.rounds.length, 2, 'Expected 2 review rounds (blocking finding -> correction -> fresh approval)');
  assert.equal(reviewRecord.rounds[0].blockingFindings.length, 1);
  assert.equal(reviewRecord.rounds[0].correction?.status, 'corrected');
  assert.equal(reviewRecord.rounds[1].blockingFindings.length, 0);
  assert.equal(reviewRecord.status, 'approved');
  assert.equal(githubState.pullRequests.length, 1, 'Correction must reuse the single PR #1');
  const { rows: skillRows } = await pool.query(
    'SELECT skill_name, COUNT(*)::int AS count FROM skill_invocation_events WHERE jira_key=$1 AND run=$2 GROUP BY skill_name ORDER BY skill_name',
    [jiraKey, runNumber],
  );
  assert.deepEqual(Object.fromEntries(skillRows.map(row => [row.skill_name, row.count])), {
    'planner-clarity@1.0.0': 1,
    'implementer-red@1.0.0': 2,
    'implementer-green@1.0.0': 2,
    'review-acceptance@1.0.0': 2,
  }, 'real native workflow records each logical role skill once, including correction and fresh review');


  // 4. Approve the PR once through the working pair dashboard API
  const configResp = await fetch(`${apiBaseUrl}/api/dashboard/config`, { headers: dashboardHeaders });
  assert.equal(configResp.status, 200);
  const dashboardConfig = await configResp.json();
  const approve = (decision) => fetch(`${apiBaseUrl}/api/dashboard/decisions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(dashboardConfig.decisionToken ? { 'x-dashboard-token': dashboardConfig.decisionToken } : {}),
      ...dashboardHeaders,
    },
    body: JSON.stringify({
      jiraKey,
      run: runNumber,
      executionId: decision.executionId,
      gate: 'pr-approval',
      revision: decision.revision,
      decisionRound: decision.decisionRound,
      action: 'approve',
      actor: dashboardConfig.supervisor ?? 'U01PILOTSUP',
      reason: 'Approved after correction and fresh Codex review',
    }),
  });

  if (process.env.EDIT_DESCRIPTION_BEFORE_MERGE === '1') {
    // No webhook is sent: only the pre-merge recheck can notice this edit.
    jiraState.description += '\n- Trim whitespace-only names.';
    assert.equal((await approve(pendingDecision)).status, 200);
    const renewedDecision = await waitFor(async () => {
      const res = await fetch(`${apiBaseUrl}/api/dashboard/queue?project=${encodeURIComponent(projectKey)}`, { headers: dashboardHeaders });
      const items = res.ok ? (await res.json()).items ?? [] : [];
      return items.find((item) => item.jiraKey === jiraKey && item.gate === 'pr-approval'
        && item.decisionRound > pendingDecision.decisionRound) ?? null;
    }, 'a new PR approval after the description changed', 90_000);
    assert.equal(githubState.pullRequests[0].merged ?? false, false, 'The outdated approval must not merge the PR');
    assert.equal(jiraState.status, 'In Progress');

    const { rows: replans } = await pool.query(
      `SELECT detail FROM run_recovery_events WHERE jira_key = $1 AND run = $2 AND event_type = 'replan-executed'`,
      [jiraKey, runNumber],
    );
    assert.equal(replans.length, 1);
    const { rows: approvals } = await pool.query('SELECT rounds FROM pr_approval_runs WHERE jira_key = $1 AND run = $2', [jiraKey, runNumber]);
    assert.equal(approvals[0].rounds[0].status, 'invalidated');
    assert.match(approvals[0].rounds[0].invalidationReason, /description changed/);

    // Formatting alone must not trigger another replan.
    jiraState.description = jiraState.description.replaceAll('\n- ', '\r\n*   ');
    assert.equal((await approve(renewedDecision)).status, 200);
    await temporal.workflow.getHandle(`jira-lead/${jiraKey}/${runNumber}`).result();
    assert.equal(jiraState.status, 'Done');
    assert.equal(githubState.pullRequests.length, 1);
    assert.equal(githubState.pullRequests[0].merged, true);
    console.log('PRE_MERGE_DESCRIPTION_EDIT_OK');
  } else {
  const approveResp = await approve(pendingDecision);
  const approveText = await approveResp.text();
  assert.equal(approveResp.status, 200, `dashboard approve failed: ${approveText}`);
  const approveBody = JSON.parse(approveText);
  assert.equal(approveBody.status, 'accepted');

  // 5. Send a stale cross-channel reply from Slack for the same gate — must be rejected without a second decision
  const slackTimestamp = String(Math.floor(Date.now() / 1000));
  const slackActionValue = JSON.stringify({
    jiraKey,
    run: runNumber,
    executionId: pendingDecision.executionId,
    gate: 'pr-approval',
    revision: githubState.headShasSeen[0] ?? approvedHeadSha,
    decisionRound: pendingDecision.decisionRound,
  });
  const slackPayload = `payload=${encodeURIComponent(JSON.stringify({
    type: 'block_actions',
    team: { id: slackTeamId },
    user: { id: slackSupervisorId },
    response_url: 'https://hooks.slack.com/actions/T01PILOTTEAM/1/stale',
    actions: [{ action_id: 'decision:approve', value: slackActionValue }],
  }))}`;
  const slackSig = `v0=${createHmac('sha256', slackSigningSecret).update(`v0:${slackTimestamp}:${slackPayload}`).digest('hex')}`;
  const staleSlackResp = await fetch(`${apiBaseUrl}/webhooks/slack/decisions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'x-slack-request-timestamp': slackTimestamp,
      'x-slack-signature': slackSig,
    },
    body: slackPayload,
  });
  assert.equal(staleSlackResp.status, 200);
  const staleSlackText = await staleSlackResp.text();
  assert.match(staleSlackText, /stale|already|recorded|superseded|not pending/i);

  // 6. Wait for the workflow to complete protected merge + post-merge summary + Jira Done transition
  const workflowId = `jira-lead/${jiraKey}/${runNumber}`;
  const handle = temporal.workflow.getHandle(workflowId);
  await handle.result();

  // Send one more duplicate Jira delivery AFTER completion to prove terminal idempotency
  const postCloseDuplicate = await fetch(`${apiBaseUrl}/webhooks/jira`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-signature': signJira(jiraPayload) },
    body: jiraPayload,
  });
  assert.equal(postCloseDuplicate.status, 202);
  assert.equal(postCloseDuplicate.headers.get('x-erwin-webhook-replay'), 'true');
  assert.equal((await temporal.workflow.getHandle(`jira-intake/${jiraKey}`).describe()).runId, allocationRunId,
    'A replayed Ready delivery cannot even start another allocation reconciliation');

  // 7. Verify final state across Jira, GitHub, PostgreSQL, and APIs
  assert.equal(jiraState.status, 'Done', `Expected Jira status Done, got ${jiraState.status}`);
  assert.ok(jiraState.transitions.some((t) => t.from === 'Ready' && t.to === 'In Progress'), 'Missing Ready -> In Progress transition');
  assert.ok(jiraState.transitions.some((t) => t.from === 'In Progress' && t.to === 'Done'), 'Missing In Progress -> Done transition');
  assert.equal(githubState.pullRequests.length, 1, 'Expected exactly 1 GitHub PR');
  assert.equal(githubState.pullRequests[0].merged, true, 'Expected PR #1 to be merged');
  assert.equal(githubState.mergeCommitSha, approvedHeadSha, 'Expected protected merge of the exact approved head SHA');

  const { rows: runRows } = await pool.query('SELECT COUNT(*)::int AS count FROM jira_runs WHERE jira_key = $1', [jiraKey]);
  const { rows: decisionRows } = await pool.query('SELECT COUNT(*)::int AS count FROM human_decisions WHERE jira_key = $1 AND run = $2', [jiraKey, runNumber]);
  assert.equal(runRows[0].count, 1, 'Expected exactly 1 Jira Run');
  assert.equal(decisionRows[0].count, skillClarityGap ? 2 : 1, 'Expected one PR decision and one clarity decision only when required');

  const postMergeResp = await fetch(`${apiBaseUrl}/runs/${encodeURIComponent(jiraKey)}/${runNumber}/post-merge`);
  assert.equal(postMergeResp.status, 200);
  const postMergeRecord = await postMergeResp.json();
  assert.equal(postMergeRecord.status, 'closed');
  assert.equal(postMergeRecord.jiraSync?.status, 'done');

  const eventsResp = await fetch(`${apiBaseUrl}/simulated-runs/${encodeURIComponent(jiraKey)}/${runNumber}/events`);
  assert.equal(eventsResp.status, 200);
  const eventsData = await eventsResp.json();
  const timeline = [];
  const starts = new Map();
  for (const event of eventsData.events ?? []) {
    if (event.status === 'started') starts.set(event.step_number, new Date(event.occurred_at).getTime());
    else {
      const startMs = starts.get(event.step_number) ?? new Date(event.occurred_at).getTime();
      timeline.push({
        stepNumber: event.step_number,
        step: event.step,
        outcome: event.status,
        durationMs: Math.max(0, new Date(event.occurred_at).getTime() - startMs),
      });
    }
  }

  const evidence = buildPilotDeliveryEvidence({
    jiraKey,
    run: runNumber,
    workflowId,
    executionId: pendingDecision.executionId,
    repository: `${githubOwner}/${githubRepo}`,
    baseBranch: 'main',
    mergePath: 'serialized-fallback',
    setupRequirements: [
      'Docker Compose stack (PostgreSQL, Temporal, Fastify API, Worker, Dashboard working pair)',
      'Signed Jira webhook (/webhooks/jira) and Jira project readiness registration',
      'Signed Slack interactions (/webhooks/slack/decisions) and supervisor ID',
      'Pinned Claude Code (planner/implementer) and Codex (read-only reviewer) subscription accounts',
      'Protected main branch with strict required status checks (ADR-0012 serialized merge fallback for personal repo)',
    ],
    jiraIssueUrl: `${jiraBaseUrl}/browse/${jiraKey}`,
    jiraFinalStatus: jiraState.status,
    pullRequestUrl: githubState.pullRequests[0].html_url,
    pullRequestNumber: githubState.pullRequests[0].number,
    mergeCommitSha: githubState.mergeCommitSha,
    postMerge: { metrics: postMergeRecord.metrics },
    timeline,
    counts: {
      runs: runRows[0].count,
      pullRequests: githubState.pullRequests.length,
      humanDecisions: decisionRows[0].count,
      correctionRounds: 1,
      staleChannelRepliesRejected: 1,
      duplicateJiraDeliveriesIgnored: 2,
    },
  });

  const report = renderPilotDeliveryReport(evidence);
  console.log(report);
  console.log('PILOT_DELIVERY_E2E_JSON=' + JSON.stringify(evidence));
  console.log('Pilot delivery end-to-end acceptance scenario passed.');
  }
} catch (error) {
  console.error('API logs:\n' + apiLogs);
  throw error;
} finally {
  if (maintenanceWorker) {
    maintenanceWorker.shutdown();
    await maintenancePromise?.catch(() => undefined);
  }
  if (worker) {
    worker.shutdown();
    await workerPromise?.catch(() => undefined);
  }
  apiProc.kill('SIGTERM');
  await delay(200);
  jiraServer.close();
  githubServer.close();
  slackServer.close();
  await connection.close();
  await nativeConnection.close();
  await pool.end();
  await maintenancePool.end();
  rmSync(root, { recursive: true, force: true });
}
