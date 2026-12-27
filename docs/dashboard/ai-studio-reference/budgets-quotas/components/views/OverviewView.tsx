import { ArrowRight, ArrowUpRight, AlertTriangle, CheckCircle2 } from 'lucide-react';
import type {
  BlockedReservation,
  BudgetAccount,
  PaceDecisionRecord,
  PendingDecision,
  ProjectFilter,
  ProviderQuota,
  SpendSummary,
} from '../../types/budgets';
import type { ActiveSection, QuotasSubTab } from '../../types/ui';
import { computeWeeklyBarGeometry, formatUsd } from '../../utils/budgetsLogic';

interface OverviewViewProps {
  summary: SpendSummary;
  projectFilter: ProjectFilter;
  providers: ProviderQuota[];
  reservations: BlockedReservation[];
  decisions: PendingDecision[];
  accounts: BudgetAccount[];
  paceDecision: PaceDecisionRecord | null;
  onNavigate: (section: ActiveSection, opts?: { quotasTab?: QuotasSubTab; openPace?: boolean; reservationId?: string }) => void;
  onOpenTaskPreview: (route: string) => void;
}

export function OverviewView({
  summary,
  projectFilter,
  providers,
  reservations,
  decisions,
  accounts,
  paceDecision,
  onNavigate,
  onOpenTaskPreview,
}: OverviewViewProps) {
  const isAlert = summary.projectAlertState === 'alert';
  const attentionAccounts = accounts.filter(
    (a) => a.status === 'Exhausted' || a.status === 'Buffer reached'
  );
  const approvalsWord = summary.approvalsCount === 1 ? 'approval' : 'approvals';
  const timedWord = summary.timedWaitsCount === 1 ? 'timed wait' : 'timed waits';
  const scopeLabel = projectFilter === 'ALL' ? 'All projects' : projectFilter;

  return (
    <div className="stage-enter space-y-6">
      {/* Clean Page Title */}
      <div className="flex flex-col gap-1">
        <h1 className="text-[24px] font-bold tracking-tight text-[var(--text)] [text-wrap:balance]">
          Spend &amp; capacity overview
        </h1>
        <p className="text-[13.5px] text-[var(--muted)]">
          Showing <span className="font-medium text-[var(--text-soft)]">{scopeLabel}</span>
          <span aria-hidden="true"> · </span>
          <span>Switch views in the menu to inspect full provider windows, reservations, or budget accounts.</span>
        </p>
      </div>

      {/* Flat Hairline 4-Metric Strip (No nested card soup) */}
      <section
        aria-label="Spend and budget summary"
        className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-[var(--line)] rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel)] overflow-hidden"
      >
        <div className="p-4 sm:p-5 border-r border-[var(--line)] lg:border-r-0">
          <div className="text-[12px] font-medium text-[var(--muted)]">Daily spend</div>
          <div className="mt-1.5 font-mono-num text-[22px] font-bold tracking-tight text-[var(--text)]">
            {formatUsd(summary.daily.total)}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-1.5 font-mono-num text-[11.5px] text-[var(--muted)]">
            <span className="whitespace-nowrap">Sub {formatUsd(summary.daily.subscription)}</span>
            <span className="hidden sm:inline" aria-hidden="true">·</span>
            <span className="whitespace-nowrap">API {formatUsd(summary.daily.api)}</span>
          </div>
        </div>

        <div className="p-4 sm:p-5">
          <div className="text-[12px] font-medium text-[var(--muted)]">Monthly spend</div>
          <div className="mt-1.5 font-mono-num text-[22px] font-bold tracking-tight text-[var(--text)]">
            {formatUsd(summary.monthly.total)}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-1.5 font-mono-num text-[11.5px] text-[var(--muted)]">
            <span className="whitespace-nowrap">Sub {formatUsd(summary.monthly.subscription)}</span>
            <span className="hidden sm:inline" aria-hidden="true">·</span>
            <span className="whitespace-nowrap">API {formatUsd(summary.monthly.api)}</span>
          </div>
        </div>

        <div className="p-4 sm:p-5 border-r border-[var(--line)] lg:border-r-0">
          <div className="text-[12px] font-medium text-[var(--muted)]">Active reserved</div>
          <div className="mt-1.5 font-mono-num text-[22px] font-bold tracking-tight text-[var(--text)]">
            {formatUsd(summary.activeReserved)}
          </div>
          <div className="mt-1 text-[11.5px] text-[var(--muted)]">
            In-flight step reservations
          </div>
        </div>

        <div className="p-4 sm:p-5">
          <div className="flex items-center justify-between gap-2 text-[12px] font-medium text-[var(--muted)]">
            <span>{summary.remainingProjectLabel}</span>
            {isAlert ? (
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--warning-text)]" aria-hidden="true" />
            ) : (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--success-text)]" aria-hidden="true" />
            )}
          </div>
          <div className="mt-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="font-mono-num text-[22px] font-bold tracking-tight text-[var(--text)]">
              {formatUsd(summary.remainingProjectBudgets)}
            </span>
            <span className="font-mono-num text-[11.5px] text-[var(--muted)]">
              Global {formatUsd(summary.remainingGlobalBudget)}
            </span>
          </div>
          <div
            className={`mt-1 text-[11.5px] font-medium ${
              isAlert ? 'text-[var(--warning-text)]' : 'text-[var(--success-text)]'
            }`}
          >
            {summary.projectAlertText}
          </div>
        </div>
      </section>

      {/* Main 2-Column Balanced Stage */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] items-stretch">
        {/* Left: Compact Provider Capacity Snapshot */}
        <section
          aria-labelledby="overview-providers-heading"
          className="flex flex-col rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel)]"
        >
          <div className="flex items-center justify-between gap-3 border-b border-[var(--line)] px-5 py-3.5">
            <div>
              <h2 id="overview-providers-heading" className="text-[14px] font-semibold text-[var(--text)]">
                Provider capacity
              </h2>
              <p className="text-[12px] text-[var(--muted)]">
                {providers.length} subscription providers · Measured vs. Estimated
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('quotas', { quotasTab: 'both' })}
              className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--accent-text)] hover:underline whitespace-nowrap shrink-0"
            >
              Open quotas
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>

          <div className="divide-y divide-[var(--line)] flex-1">
            {providers.map((provider) => {
              const geom = computeWeeklyBarGeometry({
                usedTokens: provider.weeklyQuota.usedTokens,
                paceAllowanceTokens: provider.weeklyQuota.paceAllowanceTokens,
                agentCapTokens: provider.weeklyQuota.agentCapTokens,
                totalLimitTokens: provider.weeklyQuota.totalLimitTokens,
                interactiveReserveTokens: provider.weeklyQuota.interactiveReserveTokens,
              });
              const isClaude = provider.id === 'claude-code';
              const isDecided = isClaude && paceDecision !== null;
              const statusText = isClaude
                ? isDecided
                  ? `Decided: ${paceDecision.optionLabel}`
                  : 'Pace approval needed'
                : 'Timed wait (auto-resumes 15:00 UTC)';
              const statusClass = isClaude
                ? isDecided
                  ? 'text-[var(--accent-text)]'
                  : 'text-[var(--danger-text)]'
                : 'text-[var(--warning-text)]';
              const barFill = geom.isPastPace
                ? isDecided
                  ? 'bg-[var(--accent)]'
                  : 'bg-[var(--danger-fill)]'
                : 'bg-[var(--success-fill)]';

              return (
                <button
                  key={provider.id}
                  type="button"
                  onClick={() => onNavigate('quotas', { quotasTab: provider.id })}
                  className="group flex w-full flex-col gap-2.5 px-5 py-4 text-left transition-colors hover:bg-[var(--panel-muted)]/60"
                >
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className="font-mono text-[14px] font-semibold text-[var(--text)]">
                        {provider.name}
                      </span>
                      <span className="text-[11.5px] text-[var(--muted)]">
                        {provider.sourceLabel} · {provider.billing}
                      </span>
                    </div>
                    <span className={`text-[12px] font-medium ${statusClass}`}>
                      {statusText}
                    </span>
                  </div>

                  {/* Minimal Weekly Track */}
                  <div className="space-y-1">
                    <div className="flex items-center justify-between text-[11.5px] text-[var(--muted)]">
                      <span>Weekly usage</span>
                      <span className="font-mono-num text-[var(--text-soft)]">
                        {provider.weeklyQuota.usedLabel} / {provider.weeklyQuota.agentCapLabel}{' '}
                        <span className="text-[var(--muted)]">
                          (pace {provider.weeklyQuota.paceAllowanceLabel})
                        </span>
                      </span>
                    </div>
                    <div className="relative h-2.5 w-full overflow-hidden rounded-[var(--radius-full)] bg-[var(--panel-muted)]">
                      <div
                        className="reserve-hatch absolute inset-y-0 right-0"
                        style={{ width: `${geom.reservePct}%` }}
                        aria-hidden="true"
                      />
                      <div
                        className={`h-full ${barFill}`}
                        style={{ width: `${geom.usedPct}%` }}
                      />
                      <div
                        className="absolute inset-y-0 w-[2px] -translate-x-1/2 bg-[var(--warning-fill)]"
                        style={{ left: `${geom.pacePct}%` }}
                        aria-hidden="true"
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--muted)]">
                    <span className="font-mono-num">
                      5h window: {provider.fiveHourWindow.usedLabel} / {provider.fiveHourWindow.limitLabel} ({provider.fiveHourWindow.leftLabel})
                    </span>
                    <span className="inline-flex items-center gap-1 text-[var(--accent-text)] opacity-85 group-hover:opacity-100">
                      Details
                      <ArrowRight className="h-3 w-3" aria-hidden="true" />
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {/* Right: Focused Action Queue (Progressive Disclosure) */}
        <section
          aria-labelledby="overview-actions-heading"
          className="flex flex-col rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel)]"
        >
          <div className="flex items-center justify-between gap-3 border-b border-[var(--line)] px-5 py-3.5">
            <div>
              <h2 id="overview-actions-heading" className="text-[14px] font-semibold text-[var(--text)]">
                Needs attention
              </h2>
              <p className="font-mono-num text-[12px] text-[var(--muted)]">
                {summary.approvalsCount} {approvalsWord} · {summary.timedWaitsCount} {timedWord} · {attentionAccounts.length} accounts near limit
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('decisions')}
              className="inline-flex items-center gap-1 text-[12px] font-medium text-[var(--accent-text)] hover:underline whitespace-nowrap shrink-0"
            >
              All decisions
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>

          <div className="divide-y divide-[var(--line)] flex-1">
            {decisions.map((item) => {
              const isResolvedPace = item.kind === 'weekly-pace' && paceDecision !== null;
              return (
                <div
                  key={item.id}
                  className="flex items-start justify-between gap-3 px-5 py-3.5"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11.5px] text-[var(--muted)]">
                      <span
                        className={
                          isResolvedPace
                            ? 'font-medium text-[var(--accent-text)]'
                            : item.kind === 'weekly-pace'
                              ? 'font-medium text-[var(--warning-text)]'
                              : 'font-medium text-[var(--text-soft)]'
                        }
                      >
                        {isResolvedPace ? `Decided: ${paceDecision.optionLabel}` : item.kindLabel}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono">{item.scope}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono-num">{isResolvedPace ? 'Done' : item.waitingLabel}</span>
                    </div>
                    <div className="mt-0.5 text-[13px] font-semibold text-[var(--text)]">
                      {item.title}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      if (item.actionType === 'pace-decision') {
                        onNavigate('decisions', { openPace: true });
                      } else {
                        onOpenTaskPreview(item.actionTarget);
                      }
                    }}
                    className="mt-0.5 inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-md)] border border-[var(--line)] px-2.5 py-1.5 text-[11.5px] font-medium text-[var(--text-soft)] transition-colors hover:border-[var(--accent)] hover:text-[var(--accent-text)] whitespace-nowrap"
                  >
                    {item.actionType === 'pace-decision' ? 'Review' : 'Open'}
                    <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                  </button>
                </div>
              );
            })}
          </div>

          {/* Quiet Footer Shortcuts to Waits & Budgets */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] px-5 py-3 text-[12px] text-[var(--muted)]">
            <button
              type="button"
              onClick={() => onNavigate('waits')}
              className="hover:text-[var(--accent-text)] transition-colors"
            >
              Inspect {reservations.length} blocked {reservations.length === 1 ? 'wait' : 'waits'} →
            </button>
            <button
              type="button"
              onClick={() => onNavigate('budgets')}
              className="hover:text-[var(--accent-text)] transition-colors"
            >
              View {accounts.length} budget accounts →
            </button>
          </div>
        </section>
      </div>
    </div>
  );
}
