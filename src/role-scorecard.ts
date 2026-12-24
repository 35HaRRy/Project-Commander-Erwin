import {
  assignmentRoles,
  catalogModel,
  type AssignmentRole,
  type ExecutableAssignmentDecision,
  type RoleAssignment,
} from './agent-assignments';
import type { ReportRole, RoutingSessionEvidence, RunReport } from './task-pr-report';

export const monthPattern = '^[0-9]{4}-(0[1-9]|1[0-2])$';

export const routingReviewPolicy = Object.freeze({
  minimumMergedPullRequests: 5,
  minimumCostReduction: 0.1,
  minimumFirstPassCiGain: 0.1,
  maximumCostIncreaseForCiGain: 0.1,
});

export const agreementThreshold = 0.9;

export const stage1DecisionPoints = [
  'risk-classification', 'clarity-gate', 'execution-mode', 'tier-routing', 'execution-mode-reassessment',
] as const;
export type Stage1DecisionPoint = (typeof stage1DecisionPoints)[number];

export interface ScorecardRunRecord {
  report: RunReport;
  sessions: readonly RoutingSessionEvidence[];
  pins: readonly { role: AssignmentRole; model: string }[];
  executedRoles: readonly AssignmentRole[];
  measuredCosts: readonly { role: ScorecardRow['role']; costMicros: number }[];
  simulated: boolean;
}

export interface ScorecardRow {
  role: Exclude<ReportRole, 'orchestrator'>;
  tier: string;
  model: string;
  provider: string;
  runs: string[];
  runCount: number;
  mergedPullRequests: number;
  costMicros: number;
  costMeasuredRuns: number;
  costPerMergedPrMicros: number | null;
  firstPassCi: { passed: number; measured: number; rate: number | null };
  rework: { totalRounds: number; averagePerRun: number };
  findingsBySeverity: { critical: number; major: number; minor: number; note: number; total: number };
  escalations: { total: number; averagePerRun: number };
  modelEscalations: number;
}

export interface RoleScorecard {
  month: string;
  period: { start: string; end: string };
  runs: string[];
  totals: { runCount: number; mergedPullRequests: number; excludedSimulatedRuns: number };
  rows: ScorecardRow[];
}

export interface RoleRoutingReview {
  role: AssignmentRole;
  status: 'change-recommended' | 'keep-current' | 'insufficient-evidence' | 'not-executable';
  current: RoleAssignment;
  proposed: RoleAssignment | null;
  reasons: string[];
  evidence: { current: ScorecardRow | null; proposed: ScorecardRow | null };
}

export interface DecisionComparison {
  decisionPoint: Stage1DecisionPoint;
  evaluator: string;
  evaluatorVersion: string;
  agreed: boolean;
}

export interface DecisionPointAgreement {
  decisionPoint: Stage1DecisionPoint;
  status: 'measured' | 'no-comparison-data';
  evaluators: {
    evaluator: string;
    evaluatorVersion: string;
    compared: number;
    agreed: number;
    agreementRate: number;
    meetsThreshold: boolean;
  }[];
}

export function monthPeriod(month: string): { start: string; end: string } {
  if (!new RegExp(monthPattern).test(month)) throw new Error('month must use the YYYY-MM format.');
  const start = new Date(`${month}-01T00:00:00.000Z`);
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + 1);
  return { start: start.toISOString(), end: end.toISOString() };
}

export function previousMonth(at: Date): string {
  const first = new Date(at);
  first.setUTCDate(1);
  first.setUTCMonth(first.getUTCMonth() - 1);
  return first.toISOString().slice(0, 7);
}

function finishedAt(report: RunReport): string | null {
  const terminal = report.prReport.timePerStep
    .filter((step) => step.endedAt && (step.step === 'close' || ['failed', 'cancelled', 'rejected'].includes(step.outcome)))
    .map((step) => step.endedAt as string);
  return terminal.sort((left, right) => Date.parse(left) - Date.parse(right))[0] ?? null;
}

function compareSessions(left: RoutingSessionEvidence, right: RoutingSessionEvidence): number {
  return left.stepNumber - right.stepNumber || left.round - right.round || left.attemptNumber - right.attemptNumber;
}

interface RoleAttribution {
  role: ScorecardRow['role'];
  tier: string;
  model: string;
  provider: string;
  costMicros: number;
  costMeasured: boolean;
  escalated: boolean;
}

function attributeRoles(record: ScorecardRunRecord): RoleAttribution[] {
  const roles = new Set<ScorecardRow['role']>([...record.sessions.map((session) => session.role), ...record.executedRoles]);
  return [...roles].flatMap((role) => {
    const sessions = record.sessions.filter((session) => session.role === role).sort(compareSessions);
    const model = sessions[0]?.model ?? record.pins.find((pin) => pin.role === role)?.model;
    if (!model) return [];
    const known = catalogModel(model);
    const costs = record.measuredCosts.filter((cost) => cost.role === role);
    return [{
      role,
      tier: sessions[0]?.tier ?? known?.tier ?? 'unknown',
      model: known?.model ?? model,
      provider: known?.provider ?? sessions[0]?.provider ?? 'unknown',
      costMicros: costs.reduce((total, cost) => total + cost.costMicros, 0),
      costMeasured: costs.length > 0,
      escalated: new Set(sessions.map((session) => `${session.tier}|${session.model}`)).size > 1,
    }];
  });
}

export function buildRoleScorecard(month: string, records: readonly ScorecardRunRecord[]): RoleScorecard {
  const period = monthPeriod(month);
  const unique = new Map(records.map((record) => [`${record.report.jiraKey}#${record.report.run}`, record]));
  const inMonth = [...unique.entries()]
    .filter(([, record]) => {
      const finished = Date.parse(finishedAt(record.report) ?? '');
      return finished >= Date.parse(period.start) && finished < Date.parse(period.end);
    })
    .sort(([left], [right]) => left.localeCompare(right));
  const included = inMonth.filter(([, record]) => !record.simulated);

  const rows = new Map<string, { row: ScorecardRow; pullRequests: Set<string> }>();
  const allPullRequests = new Set<string>();
  for (const [runKey, { report, ...record }] of included) {
    const pullRequest = report.prReport.pullRequest;
    const mergedUrl = pullRequest?.mergedAt ? pullRequest.url || `${runKey}#${pullRequest.number}` : null;
    if (mergedUrl) allPullRequests.add(mergedUrl);
    for (const attribution of attributeRoles({ report, ...record })) {
      const key = JSON.stringify([attribution.role, attribution.tier, attribution.model]);
      let entry = rows.get(key);
      if (!entry) {
        entry = {
          pullRequests: new Set(),
          row: {
            role: attribution.role, tier: attribution.tier, model: attribution.model, provider: attribution.provider,
            runs: [], runCount: 0, mergedPullRequests: 0, costMicros: 0, costMeasuredRuns: 0, costPerMergedPrMicros: null,
            firstPassCi: { passed: 0, measured: 0, rate: null },
            rework: { totalRounds: 0, averagePerRun: 0 },
            findingsBySeverity: { critical: 0, major: 0, minor: 0, note: 0, total: 0 },
            escalations: { total: 0, averagePerRun: 0 },
            modelEscalations: 0,
          },
        };
        rows.set(key, entry);
      }
      const { row } = entry;
      row.runs.push(runKey);
      if (mergedUrl) entry.pullRequests.add(mergedUrl);
      row.costMicros += attribution.costMicros;
      if (attribution.costMeasured) row.costMeasuredRuns += 1;
      if (attribution.escalated) row.modelEscalations += 1;
      if (report.taskStatistics.ciPassedFirstTime !== null) {
        row.firstPassCi.measured += 1;
        if (report.taskStatistics.ciPassedFirstTime) row.firstPassCi.passed += 1;
      }
      row.rework.totalRounds += report.prReport.rework.totalRounds;
      row.escalations.total += report.prReport.escalations.length;
      for (const severity of ['critical', 'major', 'minor', 'note', 'total'] as const) {
        row.findingsBySeverity[severity] += report.prReport.reviewerFindingsBySeverity[severity];
      }
    }
  }

  return {
    month,
    period,
    runs: included.map(([key]) => key),
    totals: {
      runCount: included.length,
      mergedPullRequests: allPullRequests.size,
      excludedSimulatedRuns: inMonth.length - included.length,
    },
    rows: [...rows.values()].map(({ row, pullRequests }) => {
      row.runCount = row.runs.length;
      row.mergedPullRequests = pullRequests.size;
      row.costPerMergedPrMicros = pullRequests.size > 0 && row.costMeasuredRuns === row.runCount
        ? Math.round(row.costMicros / pullRequests.size)
        : null;
      row.firstPassCi.rate = row.firstPassCi.measured ? row.firstPassCi.passed / row.firstPassCi.measured : null;
      row.rework.averagePerRun = row.rework.totalRounds / row.runCount;
      row.escalations.averagePerRun = row.escalations.total / row.runCount;
      return row;
    }).sort((left, right) => left.role.localeCompare(right.role)
      || left.tier.localeCompare(right.tier) || left.model.localeCompare(right.model)),
  };
}

interface ComparableRow {
  row: ScorecardRow;
  cost: number;
  ciRate: number;
}

function comparable(row: ScorecardRow | undefined): ComparableRow | null {
  if (!row || row.mergedPullRequests < routingReviewPolicy.minimumMergedPullRequests
    || !row.costPerMergedPrMicros || row.firstPassCi.rate === null
    || row.firstPassCi.measured < routingReviewPolicy.minimumMergedPullRequests) return null;
  return { row, cost: row.costPerMergedPrMicros, ciRate: row.firstPassCi.rate };
}

function severeFindingsPerRun(row: ScorecardRow): number {
  return (row.findingsBySeverity.critical + row.findingsBySeverity.major) / row.runCount;
}

function improvement(current: ComparableRow, candidate: ComparableRow): string | null {
  if (candidate.ciRate < current.ciRate
    || candidate.row.rework.averagePerRun > current.row.rework.averagePerRun
    || candidate.row.escalations.averagePerRun > current.row.escalations.averagePerRun
    || candidate.row.modelEscalations / candidate.row.runCount > current.row.modelEscalations / current.row.runCount
    || severeFindingsPerRun(candidate.row) > severeFindingsPerRun(current.row)) return null;
  if (candidate.cost < current.cost && candidate.cost <= current.cost * (1 - routingReviewPolicy.minimumCostReduction)) {
    return 'Cost per merged PR is at least 10% lower without a quality regression.';
  }
  if (candidate.ciRate - current.ciRate >= routingReviewPolicy.minimumFirstPassCiGain
    && candidate.cost <= current.cost * (1 + routingReviewPolicy.maximumCostIncreaseForCiGain)) {
    return 'First-pass CI is at least 10 percentage points higher at comparable cost without a quality regression.';
  }
  return null;
}

export function recommendRoleChanges(
  rows: readonly ScorecardRow[],
  current: Record<AssignmentRole, RoleAssignment>,
  decisions: readonly ExecutableAssignmentDecision[],
): RoleRoutingReview[] {
  return assignmentRoles.map((role): RoleRoutingReview => {
    const assignment = { agent: current[role].agent, model: current[role].model, accountAlias: current[role].accountAlias };
    const rowFor = (model: string) => rows.find((row) => row.role === role && row.model === model
      && row.tier === catalogModel(model)?.tier);
    const currentRow = rowFor(assignment.model);
    const baseline = comparable(currentRow);
    const review = (status: RoleRoutingReview['status'], reason: string): RoleRoutingReview => ({
      role, status, current: assignment, proposed: null, reasons: [reason],
      evidence: { current: currentRow ?? null, proposed: null },
    });
    const alternatives = decisions
      .filter((decision) => decision.role === role
        && (decision.agent !== assignment.agent || decision.model !== assignment.model))
      .flatMap((decision) => {
        const evidence = comparable(rowFor(decision.model));
        return evidence ? [{ decision, evidence }] : [];
      });
    if (!baseline || alternatives.length === 0) {
      return review('insufficient-evidence', `The current model and an executable alternative each need ${routingReviewPolicy.minimumMergedPullRequests} merged PRs with measured cost and first-pass CI.`);
    }
    const best = alternatives
      .flatMap((alternative) => {
        const reason = improvement(baseline, alternative.evidence);
        return reason ? [{ ...alternative, reason }] : [];
      })
      .sort((left, right) => left.evidence.cost - right.evidence.cost
        || right.evidence.ciRate - left.evidence.ciRate
        || Number(right.decision.accountAlias === assignment.accountAlias) - Number(left.decision.accountAlias === assignment.accountAlias)
        || left.decision.defaultRank - right.decision.defaultRank
        || left.decision.accountAlias.localeCompare(right.decision.accountAlias))[0];
    if (!best) return review('keep-current', 'No executable alternative shows a material improvement without a quality regression.');
    return {
      role,
      status: 'change-recommended',
      current: assignment,
      proposed: { agent: best.decision.agent, model: best.decision.model, accountAlias: best.decision.accountAlias },
      reasons: [best.reason],
      evidence: { current: baseline.row, proposed: best.evidence.row },
    };
  });
}

type FieldCheck = (value: unknown) => boolean;
const text: FieldCheck = (value) => typeof value === 'string' && value.trim().length > 0 && value.length <= 200;
const oneOf = (...values: string[]): FieldCheck => (value) => typeof value === 'string' && values.includes(value);

const outcomeFields: Record<Stage1DecisionPoint, Record<string, FieldCheck>> = {
  'risk-classification': { isRisky: (value) => typeof value === 'boolean' },
  'clarity-gate': { status: oneOf('complete', 'missing-information') },
  'execution-mode': { mode: oneOf('native', 'subagent-driven') },
  'tier-routing': { tier: oneOf('cheap', 'mid', 'top'), effort: oneOf('low', 'medium', 'high'), model: text },
  'execution-mode-reassessment': { mode: oneOf('native', 'subagent-driven') },
};

export function normalizeDecisionOutcome(point: Stage1DecisionPoint, value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const fields = outcomeFields[point];
  if (Object.keys(source).length !== Object.keys(fields).length) return null;
  const normalized: Record<string, unknown> = {};
  for (const [field, valid] of Object.entries(fields)) {
    if (!valid(source[field])) return null;
    normalized[field] = source[field];
  }
  return normalized;
}

export function decisionOutcomesAgree(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  return Object.keys(left).every((field) => left[field] === right[field]);
}

export function summarizeStage1Agreement(comparisons: readonly DecisionComparison[]): DecisionPointAgreement[] {
  return stage1DecisionPoints.map((decisionPoint) => {
    const groups = new Map<string, DecisionPointAgreement['evaluators'][number]>();
    for (const item of comparisons) {
      if (item.decisionPoint !== decisionPoint) continue;
      const key = JSON.stringify([item.evaluator, item.evaluatorVersion]);
      const group = groups.get(key) ?? {
        evaluator: item.evaluator, evaluatorVersion: item.evaluatorVersion,
        compared: 0, agreed: 0, agreementRate: 0, meetsThreshold: false,
      };
      group.compared += 1;
      if (item.agreed) group.agreed += 1;
      group.agreementRate = group.agreed / group.compared;
      group.meetsThreshold = group.agreementRate >= agreementThreshold;
      groups.set(key, group);
    }
    return {
      decisionPoint,
      status: groups.size ? 'measured' : 'no-comparison-data',
      evaluators: [...groups.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([, group]) => group),
    };
  });
}
