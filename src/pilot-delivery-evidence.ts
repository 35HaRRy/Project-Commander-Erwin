export interface PilotStepTiming {
  stepNumber: number;
  step: string;
  outcome: string;
  durationMs: number;
}

export interface PilotDeliveryEvidenceInput {
  jiraKey: string;
  run: number;
  workflowId: string;
  executionId: string;
  repository: string;
  baseBranch: string;
  mergePath: 'native-queue' | 'serialized-fallback';
  setupRequirements: string[];
  jiraIssueUrl: string;
  jiraFinalStatus: string;
  pullRequestUrl: string;
  pullRequestNumber: number;
  mergeCommitSha: string;
  postMerge: {
    metrics: {
      leadTimeMs: number;
      humanWaitMs: number;
      ciRounds: number;
      ciFailures: number;
      reviewRounds: number;
      spendMicros: number;
      outcome: string;
      changedFiles: string[];
    };
  };
  timeline: PilotStepTiming[];
  counts: {
    runs: number;
    pullRequests: number;
    humanDecisions: number;
    correctionRounds: number;
    staleChannelRepliesRejected: number;
    duplicateJiraDeliveriesIgnored: number;
  };
}

export interface PilotDeliveryEvidence {
  jira: {
    key: string;
    run: number;
    issueUrl: string;
    finalStatus: string;
  };
  workflow: {
    workflowId: string;
    executionId: string;
  };
  github: {
    repository: string;
    baseBranch: string;
    pullRequestNumber: number;
    pullRequestUrl: string;
    mergeCommitSha: string;
    mergePath: 'native-queue' | 'serialized-fallback';
    changedFiles: string[];
  };
  setupRequirements: string[];
  cost: {
    spendMicros: number;
    spendUsd: string;
  };
  timings: {
    leadTimeMs: number;
    humanWaitMs: number;
    ciRounds: number;
    ciFailures: number;
    reviewRounds: number;
    steps: PilotStepTiming[];
  };
  idempotency: {
    runs: number;
    pullRequests: number;
    humanDecisions: number;
    correctionRounds: number;
    staleChannelRepliesRejected: number;
    duplicateJiraDeliveriesIgnored: number;
  };
}

export function formatMicroUsd(micros: number): string {
  const safe = Number.isFinite(micros) ? Math.max(0, Math.round(micros)) : 0;
  const whole = Math.floor(safe / 1_000_000);
  const fraction = String(safe % 1_000_000).padStart(6, '0');
  return `${whole}.${fraction}`;
}

export function buildPilotDeliveryEvidence(input: PilotDeliveryEvidenceInput): PilotDeliveryEvidence {
  const spendMicros = Math.max(0, Math.round(input.postMerge.metrics.spendMicros));
  return {
    jira: {
      key: input.jiraKey,
      run: input.run,
      issueUrl: input.jiraIssueUrl,
      finalStatus: input.jiraFinalStatus,
    },
    workflow: {
      workflowId: input.workflowId,
      executionId: input.executionId,
    },
    github: {
      repository: input.repository,
      baseBranch: input.baseBranch,
      pullRequestNumber: input.pullRequestNumber,
      pullRequestUrl: input.pullRequestUrl,
      mergeCommitSha: input.mergeCommitSha,
      mergePath: input.mergePath,
      changedFiles: [...input.postMerge.metrics.changedFiles],
    },
    setupRequirements: [...input.setupRequirements],
    cost: {
      spendMicros,
      spendUsd: formatMicroUsd(spendMicros),
    },
    timings: {
      leadTimeMs: input.postMerge.metrics.leadTimeMs,
      humanWaitMs: input.postMerge.metrics.humanWaitMs,
      ciRounds: input.postMerge.metrics.ciRounds,
      ciFailures: input.postMerge.metrics.ciFailures,
      reviewRounds: input.postMerge.metrics.reviewRounds,
      steps: input.timeline.map((entry) => ({ ...entry })),
    },
    idempotency: {
      runs: input.counts.runs,
      pullRequests: input.counts.pullRequests,
      humanDecisions: input.counts.humanDecisions,
      correctionRounds: input.counts.correctionRounds,
      staleChannelRepliesRejected: input.counts.staleChannelRepliesRejected,
      duplicateJiraDeliveriesIgnored: input.counts.duplicateJiraDeliveriesIgnored,
    },
  };
}

export function renderPilotDeliveryReport(evidence: PilotDeliveryEvidence): string {
  const stepLines = evidence.timings.steps.map(
    (entry) => `- Step ${entry.stepNumber} (${entry.step}): ${entry.outcome} (${entry.durationMs} ms)`,
  );
  const setupLines = evidence.setupRequirements.map((item) => `- ${item}`);

  return [
    `# Pilot Delivery Evidence: ${evidence.jira.key} Run ${evidence.jira.run}`,
    '',
    '## Final Links',
    `- Jira Task: ${evidence.jira.issueUrl} (status: ${evidence.jira.finalStatus})`,
    `- GitHub PR: ${evidence.github.pullRequestUrl} (#${evidence.github.pullRequestNumber}, merge commit \`${evidence.github.mergeCommitSha}\`, path: ${evidence.github.mergePath})`,
    `- Temporal Workflow: \`${evidence.workflow.workflowId}\` (execution \`${evidence.workflow.executionId}\`)`,
    '',
    '## Observed Cost and Timings',
    `- Spend: ${evidence.cost.spendMicros} micro-USD ($${evidence.cost.spendUsd})`,
    `- Lead time: ${evidence.timings.leadTimeMs} ms`,
    `- Human wait: ${evidence.timings.humanWaitMs} ms`,
    `- CI rounds: ${evidence.timings.ciRounds} (failures: ${evidence.timings.ciFailures})`,
    `- Independent review rounds: ${evidence.timings.reviewRounds} (correction rounds: ${evidence.idempotency.correctionRounds})`,
    ...stepLines,
    '',
    '## Idempotency and Guardrails',
    `- Totals: ${evidence.idempotency.runs} Run, ${evidence.idempotency.pullRequests} PR, ${evidence.idempotency.humanDecisions} human decision`,
    `- Stale cross-channel replies rejected: ${evidence.idempotency.staleChannelRepliesRejected}`,
    `- Duplicate Jira deliveries ignored: ${evidence.idempotency.duplicateJiraDeliveriesIgnored}`,
    '',
    '## Setup Requirements',
    ...setupLines,
  ].join('\n');
}
