import type { FastifyPluginAsync } from 'fastify';
import { taskDetailUrl } from './public-origin';
import { auditIngress, processVerifiedDelivery, verifySlackDelivery, type IngressAudit, type WebhookAuditContext, type WebhookDeliveryStore } from './webhook-delivery';
import {
  decisionActions, type DecisionAction, type DecisionBinding, type DecisionNotification, type DecisionReply,
  type DecisionResult,
} from './human-decision';
import type { VerificationEscalation } from './verification';
import {
  budgetHoldActions,
  formatRecoveryResultText,
  parseRecoveryBinding,
  recoveryActionPrefix,
  recoveryCommands,
  type RecoveryCommandInput,
  type RecoveryCommandResult,
} from './run-recovery';
import type { IndependentReviewEscalation } from './independent-review';
import type { ReviewPolicyNotice } from './review-consent-store';

const actionPrefix = 'decision:';
const textCallbacks: Partial<Record<DecisionAction, string>> = {
  reject: 'erwin-decision-reject',
  grill: 'erwin-decision-grill',
};
const labels: Record<DecisionAction, string> = {
  approve: 'Approve', reject: 'Reject', grill: 'Grill', 'start-as-is': 'Start as is',
};
export const slackUserId = /^[UW][A-Z0-9]+$/;
export const slackTeamId = /^T[A-Z0-9]+$/;
export const gateId = /^[a-z][a-z0-9-]{0,63}$/;
export const revisionId = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/;

function plain(text: string) {
  return { type: 'plain_text', text };
}

export function evidenceLink(value: string, allowLoopbackHttp = false) {
  const url = URL.parse(value);
  if (!url || url.username || url.password) return null;
  if (url.protocol === 'https:') return url;
  const loopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(url.hostname);
  return allowLoopbackHttp && url.protocol === 'http:' && loopback ? url : null;
}

export function createSlackActivities(config: { url: string; token: string; publicOrigin?: string }, send = fetch) {
  // Rewrite the notification link at the activity boundary, not inside Workflow code:
  // existing histories retain their deterministic decisions and persisted gate binding.
  const taskEvidence = (run: { jiraKey: string; run: number }, fallback: string): string =>
    config.publicOrigin ? taskDetailUrl(config.publicOrigin, run) : fallback;
  return {
    async notifyHumanDecision({ run, request, supervisor, reminder }: DecisionNotification) {
      const { jiraKey, run: runNumber, executionId } = run;
      const { gate, revision, reason, actions } = request;
      const binding: DecisionBinding = {
        jiraKey, run: runNumber, executionId, gate, revision,
        ...(request.decisionRound !== undefined ? { decisionRound: request.decisionRound } : {}),
      };
      const url = evidenceLink(taskEvidence(run, request.evidenceUrl), true);
      if (!url) throw new Error('Human decision evidence must be an HTTPS link, or loopback HTTP for local evidence.');
      const text = `${reminder ? 'Reminder: ' : ''}${jiraKey} Run ${runNumber} — ${reason}`;
      const response = await send(config.url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${config.token}` },
        body: JSON.stringify({
          recipient: supervisor,
          message: {
            text: `${text} | Evidence: ${url.href} | Actions: ${actions.map((action) => labels[action]).join(', ')}`,
            mrkdwn: false,
            unfurl_links: false,
            unfurl_media: false,
            blocks: [
              { type: 'section', text: plain(text) },
              { type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [
                { type: 'link', url: url.href, text: 'Open evidence' },
              ] }] },
              { type: 'actions', elements: actions.map((action) => ({
                type: 'button', text: plain(labels[action]), action_id: actionPrefix + action,
                value: JSON.stringify(binding),
              })) },
            ],
          },
        }),
      });
      if (!response.ok) throw new Error(`n8n Slack delivery failed (HTTP ${response.status})`);
    },
    async notifyVerificationEscalation({ run, escalation, supervisor }: {
      run: { jiraKey: string; run: number };
      escalation: VerificationEscalation;
      supervisor: string;
    }) {
      const text = `${run.jiraKey} Run ${run.run} is Blocked after verification round ${escalation.round}: ${escalation.failures.map((failure) => `${failure.name}: ${failure.detail}`).join(' | ')}`;
      const response = await send(config.url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${config.token}` },
        body: JSON.stringify({
          recipient: supervisor,
          message: {
            text: `${text} | Evidence: ${taskEvidence(run, escalation.target.url)}`,
            mrkdwn: false,
            unfurl_links: false,
            unfurl_media: false,
            blocks: [
              { type: 'section', text: plain(text) },
              { type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [
                { type: 'link', url: taskEvidence(run, escalation.target.url), text: config.publicOrigin ? 'Open Task detail' : 'Open the PR' },
              ] }] },
              { type: 'section', text: plain(escalation.handoff.slice(0, 2_500)) },
            ],
          },
        }),
      });
      if (!response.ok) throw new Error(`n8n Slack verification escalation failed (HTTP ${response.status})`);
    },
    async notifyMergeProtectionEscalation({ run, target, detail, supervisor }: {
      run: { jiraKey: string; run: number };
      target: { url: string; number: number };
      detail: string;
      supervisor: string;
    }) {
      const text = `${run.jiraKey} Run ${run.run} is Blocked before merge because GitHub-enforced branch protections are unavailable: ${detail}`.slice(0, 2_500);
      const response = await send(config.url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${config.token}` },
        body: JSON.stringify({
          recipient: supervisor,
          message: {
            text: `${text} | ${config.publicOrigin ? 'Task detail' : 'PR'}: ${taskEvidence(run, target.url)}`,
            mrkdwn: false,
            unfurl_links: false,
            unfurl_media: false,
            blocks: [
              { type: 'section', text: plain(text) },
              { type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [
                { type: 'link', url: taskEvidence(run, target.url), text: config.publicOrigin ? 'Open Task detail' : `Open PR #${target.number}` },
              ] }] },
            ],
          },
        }),
      });
      if (!response.ok) throw new Error(`n8n Slack merge protection escalation failed (HTTP ${response.status})`);
    },
    async notifyDeploymentIntervention({ run, target, detail, evidenceUrl, supervisor }: {
      run: { jiraKey: string; run: number };
      target: string;
      detail: string;
      evidenceUrl: string;
      supervisor: string;
    }) {
      const url = evidenceLink(taskEvidence(run, evidenceUrl), true);
      if (!url) throw new Error('Deployment intervention evidence must be an HTTPS link, or loopback HTTP for local evidence.');
      const text = `${run.jiraKey} Run ${run.run} requires operator intervention on ${target}: ${detail}`.slice(0, 2_500);
      const response = await send(config.url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${config.token}` },
        body: JSON.stringify({
          recipient: supervisor,
          message: {
            text: `${text} | Evidence: ${url.href}`,
            mrkdwn: false,
            unfurl_links: false,
            unfurl_media: false,
            blocks: [
              { type: 'section', text: plain(text) },
              { type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [
                { type: 'link', url: url.href, text: config.publicOrigin ? 'Open Task detail' : 'Open deployment record' },
              ] }] },
            ],
          },
        }),
      });
      if (!response.ok) throw new Error(`n8n Slack deployment intervention notification failed (HTTP ${response.status})`);
    },
    async notifyReviewPolicy({ notice, supervisor, evidenceBaseUrl }: {
      notice: ReviewPolicyNotice;
      supervisor: string;
      evidenceBaseUrl?: string;
    }) {
      const text = `${notice.projectKey} review policy: ${notice.detail}`.slice(0, 2_500);
      const settingsBase = config.publicOrigin ?? evidenceBaseUrl;
      const settings = settingsBase
        ? new URL(`/dashboard/settings/agents?project=${encodeURIComponent(notice.projectKey)}`, settingsBase).href
        : null;
      const response = await send(config.url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${config.token}` },
        body: JSON.stringify({
          recipient: supervisor,
          message: {
            text: settings ? `${text} | Settings: ${settings}` : text,
            mrkdwn: false,
            unfurl_links: false,
            unfurl_media: false,
            blocks: [
              { type: 'section', text: plain(text) },
              ...(settings ? [{ type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [
                { type: 'link', url: settings, text: 'Open review settings' },
              ] }] }] : []),
            ],
          },
        }),
      });
      if (!response.ok) throw new Error(`n8n Slack review policy notification failed (HTTP ${response.status})`);
    },
    async notifyIndependentReviewEscalation({ run, escalation, supervisor }: {
      run: { jiraKey: string; run: number };
      escalation: IndependentReviewEscalation;
      supervisor: string;
    }) {
      const findings = (escalation.findings.length
        ? escalation.findings.map((finding) => `${finding.severity} at ${finding.location.path}${finding.location.line ? `:${finding.location.line}` : ''}: ${finding.detail}`).join(' | ')
        : 'No structured findings were returned').slice(0, 1_800);
      const text = `${run.jiraKey} Run ${run.run} independent review is Blocked in round ${escalation.round}: ${findings}`.slice(0, 2_500);
      const response = await send(config.url, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${config.token}` },
        body: JSON.stringify({
          recipient: supervisor,
          message: {
            text: `${text} | Evidence: ${taskEvidence(run, escalation.target.url)}`,
            mrkdwn: false,
            unfurl_links: false,
            unfurl_media: false,
            blocks: [
              { type: 'section', text: plain(text) },
              { type: 'rich_text', elements: [{ type: 'rich_text_section', elements: [
                { type: 'link', url: taskEvidence(run, escalation.target.url), text: config.publicOrigin ? 'Open Task detail' : 'Open the PR' },
              ] }] },
              { type: 'section', text: plain(escalation.handoff.slice(0, 2_500)) },
            ],
          },
        }),
      });
      if (!response.ok) throw new Error(`n8n Slack independent review escalation failed (HTTP ${response.status})`);
    },
  };
}

function parseJson<T>(text: string | null): T | null {
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function parseBinding(value: unknown): DecisionBinding | null {
  if (typeof value !== 'string') return null;
  const binding = parseJson<DecisionBinding>(value);
  if (!binding || typeof binding.jiraKey !== 'string' || !/^[A-Z][A-Z0-9_]{1,19}-[1-9][0-9]{0,9}$/.test(binding.jiraKey)
    || !Number.isInteger(binding.run) || binding.run < 1 || binding.run > 2_147_483_647
    || typeof binding.executionId !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(binding.executionId)
    || typeof binding.gate !== 'string' || !gateId.test(binding.gate)
    || typeof binding.revision !== 'string' || !revisionId.test(binding.revision)
    || (binding.decisionRound !== undefined && (!Number.isInteger(binding.decisionRound) || binding.decisionRound < 1 || binding.decisionRound > 2_147_483_647))) return null;
  const { jiraKey, run, executionId, gate, revision, decisionRound } = binding;
  return {
    jiraKey, run, executionId, gate, revision,
    ...(decisionRound !== undefined ? { decisionRound } : {}),
  };
}

function resultText(result: DecisionResult) {
  if (result.status === 'unauthorized') return 'Only the authorized supervisor can decide.';
  const current = result.current;
  const detail = current
    ? `Current outcome: ${labels[current.action]} by ${current.actor} at ${current.decidedAt} (${current.gate}, ${current.revision}).`
    : 'No decision has been recorded.';
  switch (result.status) {
    case 'accepted': return `Decision recorded. ${detail}`;
    case 'duplicate': return `Decision already recorded. ${detail}`;
    case 'stale': return `This request is stale. ${detail}`;
    case 'invalid': return `That response is not available for this decision. ${detail}`;
  }
}

interface SlackInteraction {
  type?: unknown;
  team?: { id?: unknown };
  user?: { id?: unknown };
  trigger_id?: unknown;
  response_url?: unknown;
  actions?: { action_id?: unknown; value?: unknown; action_ts?: unknown }[];
  view?: {
    callback_id?: unknown;
    private_metadata?: unknown;
    state?: { values?: { reason?: { reason?: { value?: unknown } } } };
  };
}

interface SlackDecisionOptions {
  secret: string;
  deliveryStore: WebhookDeliveryStore;
  audit?: IngressAudit;
  team: string;
  supervisor: string;
  now?: () => number;
  authorizeSlackUser?: (input: {
    teamId: string;
    slackUserId: string;
    projectKey: string;
  }) => Promise<{ actor: string } | null>;
  submit: (reply: DecisionReply) => Promise<DecisionResult>;
  submitRecovery?: (command: RecoveryCommandInput) => Promise<RecoveryCommandResult>;
}

function projectKeyFromJira(jiraKey: string): string {
  return jiraKey.split('-', 1)[0];
}

export const registerSlackDecision: FastifyPluginAsync<SlackDecisionOptions> = async (app, options) => {
  app.addContentTypeParser(['application/x-www-form-urlencoded', 'application/octet-stream'], { parseAs: 'buffer' },
    (_request, body, done) => done(null, body));
  app.post<{ Body: Buffer }>('/webhooks/slack/decisions', { bodyLimit: 64_000 }, async (request, reply) => {
    const delivery = verifySlackDelivery(request.body, request.headers['x-slack-signature'],
      request.headers['x-slack-request-timestamp'], options.secret, (options.now ?? Date.now)());
    if (!delivery) {
      auditIngress(options.audit, { endpoint: 'slack', outcome: 'invalid-signature' });
      return reply.code(401).send();
    }
    const raw = new URLSearchParams(request.body.toString('utf8')).get('payload');
    const payload = parseJson<SlackInteraction>(raw);
    if (!payload) {
      auditIngress(options.audit, { endpoint: 'slack', outcome: 'invalid-payload', digest: delivery.digest });
      return reply.code(400).send();
    }
    const rawUserId = typeof payload.user?.id === 'string' ? payload.user.id : null;
    const rawTeamId = typeof payload.team?.id === 'string' ? payload.team.id : null;
    if (!rawUserId || !rawTeamId || rawTeamId !== options.team) {
      auditIngress(options.audit, { endpoint: 'slack', outcome: 'unauthorized', digest: delivery.digest });
      return reply.code(403).send();
    }

    const context: WebhookAuditContext = {};
    const capture = (binding: { jiraKey: string; run: number; executionId?: string }) => {
      context.jiraKey = binding.jiraKey;
      context.run = binding.run;
      context.executionId = binding.executionId;
    };
    // Seed correlation from an authenticated binding for replay receipts too, without using
    // the raw payload or actor as telemetry data. Dispatch still validates independently.
    const candidate = payload.type === 'block_actions' && payload.actions?.length === 1
      ? payload.actions[0]?.value : payload.type === 'view_submission' ? payload.view?.private_metadata : undefined;
    const auditedBinding = parseBinding(candidate) ?? parseRecoveryBinding(candidate);
    if (auditedBinding) capture(auditedBinding);
    let status = 200;
    function reject(code: number): undefined { status = code; return undefined; }
    try {
      const processed = await processVerifiedDelivery(options.deliveryStore, delivery, context, options.audit, async () => {
        async function resolveSlackActor(jiraKey: string): Promise<{ actor: string; verifiedByServer: boolean } | null> {
          if (options.authorizeSlackUser) {
            const mapped = await options.authorizeSlackUser({
              teamId: rawTeamId!,
              slackUserId: rawUserId!,
              projectKey: projectKeyFromJira(jiraKey),
            });
            return mapped ? { actor: mapped.actor, verifiedByServer: true } : null;
          }
          return rawUserId === options.supervisor ? { actor: rawUserId, verifiedByServer: false } : null;
        }

        if (payload.type === 'block_actions' && Array.isArray(payload.actions) && payload.actions.length === 1) {
          const actionItem = payload.actions[0];
          const budgetAction = budgetHoldActions.find(candidate => actionItem?.action_id === recoveryActionPrefix + candidate);
          const recoveryCommand = budgetAction ? 'continue' : recoveryCommands.find((candidate) => actionItem?.action_id === recoveryActionPrefix + candidate);
          if (recoveryCommand && options.submitRecovery) {
            const binding = parseRecoveryBinding(actionItem?.value);
            if (!binding) return reject(400);
            capture(binding);
            const authorized = await resolveSlackActor(binding.jiraKey);
            if (!authorized) return reject(403);
            if (budgetAction === 'custom') {
              if (typeof payload.trigger_id !== 'string' || !payload.trigger_id) return reject(400);
              return { open: { trigger_id: payload.trigger_id, view: {
                type: 'modal', callback_id: 'erwin-budget-custom', title: plain('Increase Task budget'), submit: plain('Approve amount'),
                private_metadata: JSON.stringify(binding),
                blocks: [{ type: 'input', block_id: 'reason', label: plain('Increase (whole micro-USD)'),
                  element: { type: 'plain_text_input', action_id: 'reason', max_length: 16 } }],
              } } };
            }
            const responseUrl = typeof payload.response_url === 'string' ? URL.parse(payload.response_url) : null;
            if (!responseUrl || responseUrl.origin !== 'https://hooks.slack.com' || responseUrl.username
              || responseUrl.password || !responseUrl.pathname.startsWith('/actions/')) return reject(400);
            const actionKey = typeof actionItem?.action_ts === 'string' && actionItem.action_ts
              ? actionItem.action_ts
              : typeof payload.trigger_id === 'string' && payload.trigger_id
                ? payload.trigger_id
                : 'click';
            const result = await options.submitRecovery({
              jiraKey: binding.jiraKey,
              run: binding.run,
              executionId: binding.executionId,
              checkpointId: binding.checkpointId,
              command: recoveryCommand,
              ...(budgetAction ? { budgetAction } : {}),
              actor: authorized.actor,
              channel: 'slack',
              commandId: `slack:${binding.jiraKey}:${binding.run}:${binding.checkpointId}:${budgetAction ?? recoveryCommand}:${actionKey}`,
            });
            return {
              responseUrl: responseUrl.href,
              response: { response_type: 'ephemeral', replace_original: false, text: formatRecoveryResultText(result) },
            };
          }
          const action = decisionActions.find((candidate) => actionItem?.action_id === actionPrefix + candidate);
          const binding = parseBinding(actionItem?.value);
          if (!action || !binding) return reject(400);
          capture(binding);
          const authorized = await resolveSlackActor(binding.jiraKey);
          if (!authorized) return reject(403);
          const textCallback = textCallbacks[action];
          if (textCallback) {
            if (typeof payload.trigger_id !== 'string' || !payload.trigger_id) return reject(400);
            const grill = action === 'grill';
            return { open: { trigger_id: payload.trigger_id, view: {
              type: 'modal', callback_id: textCallback,
              title: plain(grill ? 'Readiness answers' : 'Reject decision'),
              submit: plain(grill ? 'Send answers' : 'Reject'),
              private_metadata: JSON.stringify(binding),
              blocks: [{ type: 'input', block_id: 'reason', label: plain(grill ? 'Answers' : 'Reason'),
                element: { type: 'plain_text_input', action_id: 'reason', multiline: true, max_length: grill ? 2000 : 500 } }],
            } } };
          }
          const responseUrl = typeof payload.response_url === 'string' ? URL.parse(payload.response_url) : null;
          if (!responseUrl || responseUrl.origin !== 'https://hooks.slack.com' || responseUrl.username
            || responseUrl.password || !responseUrl.pathname.startsWith('/actions/')) return reject(400);
          const result = await options.submit({
            ...binding,
            actor: authorized.actor,
            action,
            ...(authorized.verifiedByServer ? { verifiedByServer: true, channel: 'slack' as const } : {}),
          });
          return {
            responseUrl: responseUrl.href,
            response: { response_type: 'ephemeral', replace_original: false, text: resultText(result) },
          };
        }

        if (payload.type === 'view_submission' && payload.view?.callback_id === 'erwin-budget-custom' && options.submitRecovery) {
          const binding = parseRecoveryBinding(payload.view.private_metadata);
          if (!binding) return reject(400);
          capture(binding);
          const authorized = await resolveSlackActor(binding.jiraKey);
          if (!authorized) return reject(403);
          const raw = payload.view.state?.values?.reason?.reason?.value;
          const amount = typeof raw === 'string' && /^[1-9][0-9]{0,15}$/.test(raw) ? Number(raw) : 0;
          if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 1_000_000_000_000_000) {
            return { response: { response_action: 'errors', errors: { reason: 'Enter a positive whole micro-USD amount.' } } };
          }
          const result = await options.submitRecovery({
            jiraKey: binding.jiraKey, run: binding.run, executionId: binding.executionId,
            checkpointId: binding.checkpointId, command: 'continue', budgetAction: 'custom', extraBudgetMicros: amount,
            actor: authorized.actor, channel: 'slack', commandId: `slack-custom:${binding.executionId}:${binding.checkpointId}:${amount}`,
          });
          if (result.status === 'accepted' || result.status === 'duplicate') return { response: { response_action: 'clear' } };
          return { response: { response_action: 'update', view: { type: 'modal', title: plain('Budget decision status'), close: plain('Close'),
            blocks: [{ type: 'section', text: plain(formatRecoveryResultText(result)) }] } } };
        }
        const submittedAction = payload.view?.callback_id === textCallbacks.reject ? 'reject'
          : payload.view?.callback_id === textCallbacks.grill ? 'grill' : null;
        if (payload.type === 'view_submission' && submittedAction && payload.view) {
          const binding = parseBinding(payload.view.private_metadata);
          const rawReason = payload.view.state?.values?.reason?.reason?.value;
          if (!binding) return reject(400);
          capture(binding);
          const authorized = await resolveSlackActor(binding.jiraKey);
          if (!authorized) return reject(403);
          const limit = submittedAction === 'grill' ? 2000 : 500;
          if (typeof rawReason !== 'string' || !rawReason.trim() || rawReason.trim().length > limit) {
            return { response: { response_action: 'errors', errors: { reason: `Enter ${submittedAction === 'grill' ? 'answers' : 'a reason'} (1–${limit} characters).` } } };
          }
          const result = await options.submit({
            ...binding,
            actor: authorized.actor,
            action: submittedAction,
            reason: rawReason.trim(),
            ...(authorized.verifiedByServer ? { verifiedByServer: true, channel: 'slack' as const } : {}),
          });
          if (result.status === 'accepted') return { response: { response_action: 'clear' } };
          return { response: { response_action: 'update', view: {
            type: 'modal', title: plain('Decision status'), close: plain('Close'),
            blocks: [{ type: 'section', text: plain(resultText(result)) }],
          } } };
        }
        return reject(400);
      }, () => status === 403 ? 'unauthorized' : status === 400 ? 'invalid-payload' : 'accepted');
      if (processed.status === 'busy') return reply.header('retry-after', '1').code(503).send();
      if (processed.status === 'replay') {
        // Do not replay response URLs, modal opens or feedback into n8n/Slack.
        return reply.header('x-erwin-webhook-replay', 'true').send({ response: {} });
      }
      return reply.code(status).send(processed.result);
    } catch {
      return reply.code(500).send();
    }
  });
};
