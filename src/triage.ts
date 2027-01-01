import type {
  Effort,
  ExecutionMode,
  PinnedStage1Bundle,
  RiskTriggerId,
  Stage1Bundle,
  Tier,
} from './triage-rules';

export interface TriageTaskInput {
  jiraKey: string;
  title: string;
  description?: string;
  labels?: readonly string[];
  workType?: string;
  affectedPaths?: readonly string[];
  estimatedFileCount?: number;
  project?: {
    confidential?: boolean;
    permittedProviders?: readonly string[];
  };
}

export interface NormalizedTriageInput {
  jiraKey: string;
  title: string;
  description: string;
  labels: string[];
  workType: string | null;
  affectedPaths: string[];
  estimatedFileCount: number | null;
  project: {
    confidential: boolean;
    permittedProviders: string[] | null;
  };
}

export interface MatchedRiskTrigger {
  id: RiskTriggerId;
  description: string;
  evidence: string[];
}

export interface RiskClassification {
  isRisky: boolean;
  label: string | null;
  preservedHumanRiskLabel: boolean;
  matchedTriggers: MatchedRiskTrigger[];
  requiresPlanApproval: boolean;
  requiresTestWriter: boolean;
  reasons: string[];
}

export interface ExecutionModeDecision {
  mode: ExecutionMode;
  provisional: boolean;
  previousMode?: ExecutionMode;
  changed?: boolean;
  triggers: string[];
  independentSubtaskCount?: number;
  reasons: string[];
}

export interface RoutingDecision {
  requestedTier: Tier;
  tier: Tier;
  effort: Effort;
  model: string;
  provider: string;
  selection: 'primary' | 'fallback' | 'tier-fallback';
  skippedCandidates: { model: string; provider: string; reason: string }[];
  reasons: string[];
}

export interface TriageOutcome {
  workType: string | null;
  risk: RiskClassification;
  executionMode: ExecutionModeDecision;
  routing: RoutingDecision;
  summary: string;
}

export interface BlockedTriageOutcome {
  status: 'blocked';
  workType: string | null;
  risk: RiskClassification;
  executionMode: ExecutionModeDecision;
  routing: {
    requestedTier: Tier;
    skippedCandidates: { model: string; provider: string; reason: string }[];
    reasons: string[];
    error: string;
  };
  summary: string;
}

export class TriageRoutingError extends Error {
  readonly inputs: NormalizedTriageInput;
  readonly outcome: BlockedTriageOutcome;

  constructor(message: string, inputs: NormalizedTriageInput, outcome: BlockedTriageOutcome) {
    super(message);
    this.name = 'TriageRoutingError';
    this.inputs = inputs;
    this.outcome = outcome;
  }
}

export interface PlanSubtask {
  id: string;
  files?: readonly string[];
  module?: string;
  dependsOn?: readonly string[];
  needsSeparateContext?: boolean;
}

export interface PlanInput {
  subtasks: readonly PlanSubtask[];
}

export interface NormalizedPlanSubtask {
  id: string;
  files: string[];
  module: string | null;
  dependsOn: string[];
  needsSeparateContext: boolean;
}

export interface NormalizedReassessmentInput {
  riskIsRisky: boolean;
  preservedHumanRiskLabel: boolean;
  previousMode: ExecutionMode;
  subtasks: NormalizedPlanSubtask[];
}

const TIER_ORDER: readonly Tier[] = ['cheap', 'mid', 'top'];

function uniqueSorted(values: readonly string[] | undefined, transform = (value: string) => value.trim()): string[] {
  if (!values?.length) return [];
  return [...new Set(values.map(transform).filter(Boolean))].sort();
}

function normalizePath(path: string): string {
  return path.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

function normalizeTaskInput(input: TriageTaskInput): NormalizedTriageInput {
  const workType = input.workType?.trim().toLowerCase() || null;
  const permitted = input.project?.permittedProviders;
  return {
    jiraKey: input.jiraKey.trim(),
    title: input.title.trim(),
    description: (input.description ?? '').trim(),
    labels: uniqueSorted(input.labels),
    workType,
    affectedPaths: uniqueSorted(input.affectedPaths, normalizePath),
    estimatedFileCount: typeof input.estimatedFileCount === 'number' ? input.estimatedFileCount : null,
    project: {
      confidential: input.project?.confidential === true,
      permittedProviders: permitted ? uniqueSorted(permitted, (item) => item.trim().toLowerCase()) : null,
    },
  };
}

function classifyRisk(input: NormalizedTriageInput, bundle: Stage1Bundle): RiskClassification {
  const humanRiskLabel = bundle.rules.humanRiskLabel;
  const preservedHumanRiskLabel = input.labels.some(
    (label) => label.toLowerCase() === humanRiskLabel.toLowerCase(),
  );
  const textCorpus = [input.title, input.description, ...input.labels].filter(Boolean).join('\n');
  const matchedTriggers: MatchedRiskTrigger[] = [];

  for (const rule of bundle.rules.riskTriggers) {
    const evidence: string[] = [];
    for (const pattern of rule.textPatterns) {
      const match = new RegExp(pattern, 'i').exec(textCorpus);
      if (match) evidence.push(`text:${(match[1] ?? match[0]).trim()}`);
    }
    for (const path of input.affectedPaths) {
      if (rule.pathPatterns.some((pattern) => new RegExp(pattern, 'i').test(path))) {
        evidence.push(`path:${path}`);
      }
    }
    const deduped = [...new Set(evidence)].sort();
    if (deduped.length > 0) {
      matchedTriggers.push({ id: rule.id, description: rule.description, evidence: deduped });
    }
  }

  const isRisky = preservedHumanRiskLabel || matchedTriggers.length > 0;
  const reasons: string[] = [];
  if (preservedHumanRiskLabel) {
    reasons.push(`Preserved existing human '${humanRiskLabel}' label on the Task.`);
  }
  for (const trigger of matchedTriggers) {
    reasons.push(`Matched risk trigger '${trigger.id}' (${trigger.description}) via ${trigger.evidence.join(', ')}.`);
  }
  if (!isRisky) {
    reasons.push('No Stage 1 risk trigger matched and no human risk label was present.');
  }

  return {
    isRisky,
    label: isRisky ? humanRiskLabel : null,
    preservedHumanRiskLabel,
    matchedTriggers,
    requiresPlanApproval: isRisky,
    requiresTestWriter: isRisky,
    reasons,
  };
}

function resolveRequestedTier(workType: string | null, bundle: Stage1Bundle): { tier: Tier; reason: string } {
  if (workType) {
    for (const tier of TIER_ORDER) {
      if (bundle.routing.tiers[tier].workTypes.includes(workType)) {
        return {
          tier,
          reason: `Work type '${workType}' maps to '${tier}' tier in routing version ${bundle.versions.routing}.`,
        };
      }
    }
    return {
      tier: bundle.routing.defaultTier,
      reason: `Work type '${workType}' is not listed in routing version ${bundle.versions.routing}; defaulted to '${bundle.routing.defaultTier}' tier.`,
    };
  }
  return {
    tier: bundle.routing.defaultTier,
    reason: `No work type supplied; defaulted to '${bundle.routing.defaultTier}' tier in routing version ${bundle.versions.routing}.`,
  };
}

type RoutingSelectionResult =
  | { ok: true; decision: RoutingDecision }
  | {
    ok: false;
    requestedTier: Tier;
    skippedCandidates: { model: string; provider: string; reason: string }[];
    reasons: string[];
    error: string;
  };

/** A native Planner may propose scope, not silently widen the risk approval
 * class of a Run. Reuse the pinned path rules, independent of project text.
 * A previously risk-labelled Run already requires both existing human gates. */
export function nativePlanExpandsRiskScope(risk: RiskClassification, intendedFiles: readonly string[], pinned: PinnedStage1Bundle): boolean {
  if (risk.requiresPlanApproval === true && risk.requiresTestWriter === true) return false;
  return uniqueSorted(intendedFiles, normalizePath).some(path =>
    pinned.bundle.rules.riskTriggers.some(rule => rule.pathPatterns.some(pattern => new RegExp(pattern, 'i').test(path))));
}

function selectRouting(input: NormalizedTriageInput, bundle: Stage1Bundle): RoutingSelectionResult {
  const { tier: requestedTier, reason: tierReason } = resolveRequestedTier(input.workType, bundle);
  const startIndex = TIER_ORDER.indexOf(requestedTier);
  const skippedCandidates: { model: string; provider: string; reason: string }[] = [];
  const reasons = [tierReason];
  const allowlist = input.project.permittedProviders;

  for (let tierIndex = startIndex; tierIndex < TIER_ORDER.length; tierIndex++) {
    const currentTier = TIER_ORDER[tierIndex];
    const config = bundle.routing.tiers[currentTier];
    for (const [candidateIndex, candidate] of config.candidates.entries()) {
      if (input.project.confidential && candidate.free) {
        skippedCandidates.push({
          model: candidate.model,
          provider: candidate.provider,
          reason: `Excluded free model '${candidate.model}' for confidential project.`,
        });
        continue;
      }
      if (allowlist !== null && !allowlist.includes(candidate.provider.toLowerCase())) {
        skippedCandidates.push({
          model: candidate.model,
          provider: candidate.provider,
          reason: `Provider '${candidate.provider}' is not in the project's permitted providers allowlist.`,
        });
        continue;
      }
      const selection = currentTier !== requestedTier
        ? 'tier-fallback'
        : candidateIndex === 0 ? 'primary' : 'fallback';
      if (selection === 'tier-fallback') {
        reasons.push(
          `No eligible model in '${requestedTier}' tier under project constraints; fell back to '${currentTier}' tier (${candidate.model} on ${candidate.provider}).`,
        );
      } else if (selection === 'fallback') {
        reasons.push(
          `Selected fallback model '${candidate.model}' (${candidate.provider}) in '${currentTier}' tier with '${config.effort}' starting effort.`,
        );
      } else {
        reasons.push(
          `Selected primary model '${candidate.model}' (${candidate.provider}) in '${currentTier}' tier with '${config.effort}' starting effort.`,
        );
      }
      return {
        ok: true,
        decision: {
          requestedTier,
          tier: currentTier,
          effort: config.effort,
          model: candidate.model,
          provider: candidate.provider,
          selection,
          skippedCandidates,
          reasons,
        },
      };
    }
  }

  const error = `No permitted model available from '${requestedTier}' tier or higher for project allowlist [${allowlist?.join(', ') ?? 'all'}].`;
  reasons.push(error);
  return {
    ok: false,
    requestedTier,
    skippedCandidates,
    reasons,
    error,
  };
}

function decideProvisionalExecutionMode(risk: RiskClassification, bundle: Stage1Bundle): ExecutionModeDecision {
  if (risk.isRisky) {
    return {
      mode: 'subagent-driven',
      provisional: true,
      triggers: ['risk-labelled'],
      reasons: ['Task is risk-labelled; provisional execution mode is subagent-driven so every subtask is reviewed individually.'],
    };
  }
  return {
    mode: bundle.rules.executionMode.defaultMode,
    provisional: true,
    triggers: [],
    reasons: [
      `No plan is available yet and the Task is not risk-labelled; provisional execution mode defaults to '${bundle.rules.executionMode.defaultMode}'.`,
    ],
  };
}

export function triageTask(
  input: TriageTaskInput,
  pinned: PinnedStage1Bundle,
): { inputs: NormalizedTriageInput; outcome: TriageOutcome } {
  const normalized = normalizeTaskInput(input);
  const risk = classifyRisk(normalized, pinned.bundle);
  const executionMode = decideProvisionalExecutionMode(risk, pinned.bundle);
  const routingResult = selectRouting(normalized, pinned.bundle);

  const riskParts = [
    ...(risk.preservedHumanRiskLabel ? ['human label preserved'] : []),
    ...risk.matchedTriggers.map((trigger) => trigger.id),
  ];
  const riskLabel = risk.isRisky ? `risk-labelled (${riskParts.join(', ')})` : 'low risk';
  if (!routingResult.ok) {
    const summary = `Stage 1 triage blocked (${pinned.versions.rules}/${pinned.versions.routing}): ${riskLabel}, `
      + `${executionMode.mode} (provisional); ${routingResult.error}`;
    throw new TriageRoutingError(routingResult.error, normalized, {
      status: 'blocked',
      workType: normalized.workType,
      risk,
      executionMode,
      routing: {
        requestedTier: routingResult.requestedTier,
        skippedCandidates: routingResult.skippedCandidates,
        reasons: routingResult.reasons,
        error: routingResult.error,
      },
      summary,
    });
  }

  const routing = routingResult.decision;
  const summary = `Stage 1 triage (${pinned.versions.rules}/${pinned.versions.routing}): ${riskLabel}, `
    + `${executionMode.mode} (provisional), ${routing.tier} tier (${routing.model}, ${routing.effort} effort)`;

  return {
    inputs: normalized,
    outcome: {
      workType: normalized.workType,
      risk,
      executionMode,
      routing,
      summary,
    },
  };
}

function countIndependentSubtasks(subtasks: readonly NormalizedPlanSubtask[]): number {
  const dependedOn = new Set<string>();
  const scopeCounts = new Map<string, number>();

  const scopes = subtasks.map((subtask) => {
    for (const dependency of subtask.dependsOn) dependedOn.add(dependency);
    const keys = subtask.files.length > 0
      ? subtask.files.map((file) => `file:${file}`)
      : subtask.module ? [`module:${subtask.module}`] : [];
    for (const key of keys) scopeCounts.set(key, (scopeCounts.get(key) ?? 0) + 1);
    return keys;
  });

  let independent = 0;
  for (const [index, subtask] of subtasks.entries()) {
    const keys = scopes[index];
    if (subtask.dependsOn.length > 0 || dependedOn.has(subtask.id)) continue;
    if (keys.length === 0) continue;
    if (keys.every((key) => scopeCounts.get(key) === 1)) independent++;
  }
  return independent;
}

export function reassessExecutionMode(
  triageOutcome: TriageOutcome,
  plan: PlanInput,
  pinned: PinnedStage1Bundle,
): { inputs: NormalizedReassessmentInput; outcome: ExecutionModeDecision } {
  const subtasks: NormalizedPlanSubtask[] = plan.subtasks
    .map((subtask) => ({
      id: subtask.id.trim(),
      files: uniqueSorted(subtask.files, normalizePath),
      module: subtask.module?.trim() || null,
      dependsOn: uniqueSorted(subtask.dependsOn),
      needsSeparateContext: subtask.needsSeparateContext === true,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  const previousMode = triageOutcome.executionMode.mode;
  const independentSubtaskCount = countIndependentSubtasks(subtasks);
  const minIndependent = pinned.bundle.rules.executionMode.minIndependentSubtasks;
  const separateContextIds = subtasks.filter((subtask) => subtask.needsSeparateContext).map((subtask) => subtask.id);

  const triggers: string[] = [];
  const reasons: string[] = [];

  if (triageOutcome.risk.isRisky) {
    triggers.push('risk-labelled');
    reasons.push('Task is risk-labelled; subagent-driven execution is required so each subtask is reviewed individually.');
  }
  if (independentSubtaskCount >= minIndependent) {
    triggers.push('independent-subtasks');
    reasons.push(
      `Plan has ${independentSubtaskCount} independent subtasks (threshold: ${minIndependent}) with disjoint files/modules and no dependencies.`,
    );
  }
  if (separateContextIds.length > 0) {
    triggers.push('separate-context');
    reasons.push(`Subtask(s) [${separateContextIds.join(', ')}] require a separate context.`);
  }

  const mode: ExecutionMode = triggers.length > 0
    ? 'subagent-driven'
    : pinned.bundle.rules.executionMode.defaultMode;
  if (triggers.length === 0) {
    reasons.push(
      `Plan has ${independentSubtaskCount} independent subtask(s) (threshold: ${minIndependent}), no separate-context subtask, and is not risk-labelled; using '${mode}' execution.`,
    );
  }

  return {
    inputs: {
      riskIsRisky: triageOutcome.risk.isRisky,
      preservedHumanRiskLabel: triageOutcome.risk.preservedHumanRiskLabel,
      previousMode,
      subtasks,
    },
    outcome: {
      mode,
      provisional: false,
      previousMode,
      changed: mode !== previousMode,
      triggers,
      independentSubtaskCount,
      reasons,
    },
  };
}
