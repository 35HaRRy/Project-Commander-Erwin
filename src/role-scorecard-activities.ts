import type { Pool } from 'pg';
import { assignmentRoles, type RoleAssignment } from './agent-assignments';
import { pgAgentAssignmentStore, validateAssignmentCandidate } from './agent-assignment-store';
import {
  buildRoleScorecard,
  monthPeriod,
  previousMonth,
  recommendRoleChanges,
  summarizeStage1Agreement,
  type RoleRoutingReview,
  type ScorecardRunRecord,
} from './role-scorecard';
import {
  pgRoleScorecardStore,
  type RoleAssignments,
  type RoutingProposalInput,
  type StoredRoleScorecard,
} from './role-scorecard-store';
import { buildRunReport, type RunEvidenceInput, type RunReport } from './task-pr-report';
import { pgTaskPrReportStore } from './task-pr-report-store';

export const MONTHLY_ROLE_SCORECARD_SCHEDULE_ID = 'pc-erwin-role-scorecard-monthly';

function hasUsdCost(updates: unknown): boolean {
  return Array.isArray(updates) && updates.some((update) => typeof update?.costUsd === 'number' && update.currency === 'USD');
}

function implementerSessionCostMicros(modelUsage: unknown): number | null {
  const usage = modelUsage as { costUsd?: unknown; sessions?: unknown } | null | undefined;
  if (typeof usage?.costUsd !== 'number' || usage.costUsd <= 0 || !Array.isArray(usage.sessions)) return null;
  const entries = usage.sessions as ({ sessionId?: unknown; usageUpdates?: unknown } | null)[];
  const priced = new Set(entries.filter((entry) => hasUsdCost(entry?.usageUpdates)).map((entry) => entry?.sessionId));
  return entries.every((entry) => priced.has(entry?.sessionId)) ? Math.round(usage.costUsd * 1_000_000) : null;
}

// Step settlement also records configured estimates, so only settlements with reported tokens count as measured.
// A role with any unreported step or session stays unmeasured, because a partial total would understate its cost.
export function measuredCosts(evidence: RunEvidenceInput, report: RunReport): ScorecardRunRecord['measuredCosts'] {
  const reportedSteps = new Set(evidence.budgetReservations
    .filter((item) => item.status === 'settled' && ((item.inputTokens ?? 0) > 0 || (item.outputTokens ?? 0) > 0))
    .map((item) => item.stepNumber));
  const incompleteRoles = new Set(evidence.routingSessions
    .filter((session) => !reportedSteps.has(session.stepNumber))
    .map((session) => session.role));
  const costs = report.stepUsage.flatMap((step) => (
    reportedSteps.has(step.stepNumber) && step.role !== 'orchestrator' && !incompleteRoles.has(step.role)
      ? [{ role: step.role, costMicros: step.costMicros }] : []));
  if (!costs.some((cost) => cost.role === 'implementer')) {
    const costMicros = implementerSessionCostMicros(evidence.implementation?.modelUsage);
    if (costMicros !== null) costs.push({ role: 'implementer', costMicros });
  }
  return costs;
}

export function createRoleScorecardActivities({ evidencePool, writerPool }: { evidencePool: Pool; writerPool: Pool }) {
  const evidenceStore = pgRoleScorecardStore(evidencePool);
  const scorecards = pgRoleScorecardStore(writerPool);
  const reports = pgTaskPrReportStore(evidencePool);
  const assignmentStore = pgAgentAssignmentStore(evidencePool);

  async function collectRuns(month: string): Promise<ScorecardRunRecord[]> {
    const records: ScorecardRunRecord[] = [];
    for (const key of await evidenceStore.listRunKeys(month)) {
      const [evidence, pins, executedRoles] = await Promise.all([
        reports.readRunEvidence(key), evidenceStore.readRunPins(key), evidenceStore.readExecutedRoles(key),
      ]);
      if (!evidence) continue;
      const report = buildRunReport(evidence);
      records.push({
        report,
        executedRoles,
        measuredCosts: measuredCosts(evidence, report),
        sessions: evidence.routingSessions,
        pins,
        simulated: evidence.leadEvents.every((event) => event.simulated === true),
      });
    }
    return records;
  }

  async function reviewRouting(month: string, rows: Parameters<typeof recommendRoleChanges>[0]): Promise<{
    reviews: RoleRoutingReview[];
    proposal: RoutingProposalInput | null;
  }> {
    const { global } = await assignmentStore.activeVersionSnapshots();
    const { effective, executableDecisions } = await assignmentStore.resolveExecutableEffective();
    const baseline = Object.fromEntries(assignmentRoles.map((role): [string, RoleAssignment] => {
      const { agent, model, accountAlias } = effective[role];
      return [role, { agent, model, accountAlias }];
    })) as RoleAssignments;
    let assignments = baseline;
    const reviews: RoleRoutingReview[] = [];
    for (const review of recommendRoleChanges(rows, baseline, executableDecisions)) {
      if (!review.proposed) {
        reviews.push(review);
        continue;
      }
      const candidate = { ...assignments, [review.role]: review.proposed };
      const validation = await validateAssignmentCandidate(assignmentStore, {
        scopeType: 'global', projectKey: null, assignments: candidate,
      });
      if (validation.status === 'valid') {
        assignments = candidate;
        reviews.push(review);
      } else {
        reviews.push({ ...review, status: 'not-executable', reasons: [...review.reasons, ...validation.issues.map((issue) => issue.detail)] });
      }
    }
    const changes = reviews.filter((review) => review.status === 'change-recommended');
    return {
      reviews,
      proposal: changes.length ? {
        baselineVersionId: global?.versionId ?? null,
        baselineAssignments: baseline,
        assignments,
        changes,
        summary: `Role scorecard ${month}: ${changes.map((change) => `${change.role} ${change.current.model} -> ${change.proposed?.model}`).join(', ')}`,
      } : null,
    };
  }

  return {
    async generateRoleScorecard(input: { month?: string; referenceTime?: string; actor: string }): Promise<StoredRoleScorecard & { created: boolean }> {
      const now = new Date();
      const month = input.month ?? previousMonth(input.referenceTime ? new Date(input.referenceTime) : now);
      if (Date.parse(monthPeriod(month).end) > now.getTime()) {
        throw new RangeError(`Role scorecard month ${month} has not ended.`);
      }
      const existing = await scorecards.readMonth(month);
      if (existing) return { ...existing, created: false };

      const scorecard = buildRoleScorecard(month, await collectRuns(month));
      const { reviews, proposal } = await reviewRouting(month, scorecard.rows);
      const created = await scorecards.saveMonth({
        schemaVersion: 1,
        executionPolicy: 'rule-based',
        ...scorecard,
        stage1Agreement: summarizeStage1Agreement(await evidenceStore.listComparisons(month)),
        routingReview: reviews,
      }, proposal, input.actor);
      const stored = await scorecards.readMonth(month);
      if (!stored) throw new Error(`Role scorecard ${month} was not stored.`);
      return { ...stored, created };
    },
  };
}
