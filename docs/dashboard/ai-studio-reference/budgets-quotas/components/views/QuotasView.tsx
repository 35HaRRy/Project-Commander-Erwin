import { ArrowRight } from 'lucide-react';
import type {
  PaceDecisionRecord,
  ProjectFilter,
  ProviderQuota,
} from '../../types/budgets';
import type { QuotasSubTab } from '../../types/ui';
import { computeWeeklyBarGeometry } from '../../utils/budgetsLogic';

interface QuotasViewProps {
  providers: ProviderQuota[];
  projectFilter: ProjectFilter;
  activeTab: QuotasSubTab;
  onTabChange: (tab: QuotasSubTab) => void;
  paceDecision: PaceDecisionRecord | null;
  onOpenPaceDecision: () => void;
}

const TABS: Array<{ id: QuotasSubTab; label: string }> = [
  { id: 'both', label: 'Both providers' },
  { id: 'claude-code', label: 'claude-code' },
  { id: 'codex', label: 'codex' },
];

export function QuotasView({
  providers,
  projectFilter,
  activeTab,
  onTabChange,
  paceDecision,
  onOpenPaceDecision,
}: QuotasViewProps) {
  const visible =
    activeTab === 'both'
      ? providers
      : providers.filter((p) => p.id === activeTab);

  return (
    <div className="stage-enter space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-[24px] font-bold tracking-tight text-[var(--text)] [text-wrap:balance]">
            Provider capacity &amp; weekly pace
          </h1>
          <p className="mt-1 text-[13.5px] text-[var(--muted)]">
            Measured = live provider reading · Estimated = local token accounting.
          </p>
        </div>

        {/* Sub-tab Segmented Switcher */}
        <div
          role="tablist"
          aria-label="Filter provider view"
          className="inline-flex self-start items-center rounded-[var(--radius-md)] bg-[var(--panel-muted)] p-1"
        >
          {TABS.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                role="tab"
                type="button"
                aria-selected={active}
                onClick={() => onTabChange(tab.id)}
                className={`rounded-[var(--radius-sm)] px-3 py-1.5 text-[12px] font-medium whitespace-nowrap transition-colors ${
                  active
                    ? 'bg-[var(--panel)] text-[var(--text)] shadow-xs'
                    : 'text-[var(--muted)] hover:text-[var(--text)]'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Focused Provider Cards */}
      <div
        className={`grid grid-cols-1 gap-5 ${
          visible.length === 2 ? 'lg:grid-cols-2 items-stretch' : 'max-w-3xl'
        }`}
      >
        {visible.map((provider) => {
          const isClaude = provider.id === 'claude-code';
          const isMeasured = provider.source === 'measured';
          const isDecided = isClaude && paceDecision !== null;
          const trackedCount = provider.trackedStepsByFilter[projectFilter];

          const fiveHourPct = Math.max(
            0,
            Math.min(
              100,
              Math.round(
                (provider.fiveHourWindow.usedTokens /
                  Math.max(1, provider.fiveHourWindow.limitTokens)) *
                  100
              )
            )
          );
          const isFiveFull =
            provider.fiveHourWindow.usedTokens >= provider.fiveHourWindow.limitTokens;
          const isFiveHigh = !isFiveFull && fiveHourPct >= 80;
          const fiveFillClass = isFiveFull
            ? 'bg-[var(--danger-fill)]'
            : isFiveHigh
              ? 'bg-[var(--warning-fill)]'
              : 'bg-[var(--accent)]';

          const geom = computeWeeklyBarGeometry({
            usedTokens: provider.weeklyQuota.usedTokens,
            paceAllowanceTokens: provider.weeklyQuota.paceAllowanceTokens,
            agentCapTokens: provider.weeklyQuota.agentCapTokens,
            totalLimitTokens: provider.weeklyQuota.totalLimitTokens,
            interactiveReserveTokens: provider.weeklyQuota.interactiveReserveTokens,
          });
          const weeklyFillClass = geom.isPastPace
            ? isDecided
              ? 'bg-[var(--accent)]'
              : 'bg-[var(--danger-fill)]'
            : 'bg-[var(--success-fill)]';

          return (
            <article
              key={provider.id}
              className={`flex flex-col justify-between rounded-[var(--radius-lg)] bg-[var(--panel)] border ${
                isMeasured ? 'border-[var(--line-strong)]' : 'border-dashed border-[var(--line-strong)]'
              }`}
            >
              <div>
                {/* Header */}
                <div className="flex flex-wrap items-start justify-between gap-2 border-b border-[var(--line)] px-5 py-4">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="font-mono text-[16px] font-bold text-[var(--text)]">
                        {provider.name}
                      </h2>
                      <span className="text-[12px] text-[var(--muted)]">
                        {provider.billing} ·{' '}
                        <span
                          className={
                            isMeasured
                              ? 'font-semibold text-[var(--accent-text)]'
                              : 'font-medium text-[var(--text-soft)]'
                          }
                        >
                          {provider.sourceLabel}
                        </span>
                      </span>
                    </div>
                    <p className="mt-1 text-[12px] text-[var(--muted)]">
                      {provider.sourceDetail}
                    </p>
                  </div>

                  <div className="text-right text-[12px] font-semibold">
                    {isClaude ? (
                      isDecided ? (
                        <span className="text-[var(--accent-text)]">
                          Decided: {paceDecision.optionLabel}
                        </span>
                      ) : (
                        <span className="text-[var(--danger-text)]">
                          Approval required · Pace approval needed
                        </span>
                      )
                    ) : (
                      <span className="text-[var(--warning-text)]">
                        Timed wait · Within pace
                      </span>
                    )}
                  </div>
                </div>

                {/* Meters Body */}
                <div className="space-y-6 px-5 py-5">
                  {/* Quick meta row */}
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-[var(--muted)]">
                    <span>
                      Running{' '}
                      <strong className="font-mono-num text-[var(--text)]">
                        {provider.runningSteps}
                      </strong>
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>
                      Tracked{' '}
                      <strong className="font-mono-num text-[var(--text)]">
                        {trackedCount}
                      </strong>
                    </span>
                    <span className="hidden sm:inline" aria-hidden="true">·</span>
                    <span className="font-mono-num whitespace-nowrap">
                      Week {provider.weeklyQuota.weekStartedAt.slice(5, 16)} →{' '}
                      {provider.weeklyQuota.resetsAt.slice(5, 16)} UTC
                    </span>
                  </div>

                  {/* 5-Hour Window */}
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-baseline justify-between gap-2 text-[12.5px]">
                      <span className="font-medium text-[var(--text-soft)]">5-hour window</span>
                      <span className="font-mono-num text-[var(--text)]">
                        <strong>{provider.fiveHourWindow.usedLabel}</strong>
                        <span className="text-[var(--muted)]">
                          {' '}
                          / {provider.fiveHourWindow.limitLabel}
                        </span>
                        <span
                          className={`ml-2 font-medium ${
                            isFiveFull
                              ? 'text-[var(--danger-text)]'
                              : isFiveHigh
                                ? 'text-[var(--warning-text)]'
                                : 'text-[var(--success-text)]'
                          }`}
                        >
                          ({provider.fiveHourWindow.leftLabel})
                        </span>
                      </span>
                    </div>

                    <div
                      role="progressbar"
                      aria-label={`${provider.name} 5-hour token window`}
                      aria-valuenow={provider.fiveHourWindow.usedTokens}
                      aria-valuemin={0}
                      aria-valuemax={provider.fiveHourWindow.limitTokens}
                      className="h-2.5 w-full overflow-hidden rounded-[var(--radius-full)] bg-[var(--panel-muted)]"
                    >
                      <div
                        className={`h-full ${fiveFillClass}`}
                        style={{ width: `${fiveHourPct}%` }}
                      />
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--muted)]">
                      <span className="font-mono-num">
                        Resets {provider.fiveHourWindow.resetsAt}
                      </span>
                      {provider.fiveHourWindow.note ? (
                        <span className="font-medium text-[var(--warning-text)]">
                          {provider.fiveHourWindow.note}
                        </span>
                      ) : (
                        <span className="font-mono-num">{fiveHourPct}% used</span>
                      )}
                    </div>
                  </div>

                  {/* Weekly Quota Track */}
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-baseline justify-between gap-2 text-[12.5px]">
                      <span className="font-medium text-[var(--text-soft)]">
                        Weekly agent cap{' '}
                        <span className="text-[var(--muted)]">
                          (80% of {provider.weeklyQuota.totalLimitLabel})
                        </span>
                      </span>
                      <span className="font-mono-num text-[var(--text)]">
                        <strong>{provider.weeklyQuota.usedLabel}</strong>
                        <span className="text-[var(--muted)]">
                          {' '}
                          / {provider.weeklyQuota.agentCapLabel}
                        </span>
                        <span className="ml-2 text-[var(--text-soft)]">
                          ({provider.weeklyQuota.leftLabel})
                        </span>
                      </span>
                    </div>

                    <div className="pt-5">
                      <div className="relative">
                        <span
                          className={`pointer-events-none absolute -top-5 -translate-x-1/2 whitespace-nowrap font-mono-num text-[10.5px] font-semibold ${
                            geom.isPastPace && !isDecided
                              ? 'text-[var(--warning-text)]'
                              : 'text-[var(--accent-text)]'
                          }`}
                          style={{ left: `${geom.pacePct}%` }}
                        >
                          Pace {provider.weeklyQuota.paceAllowanceLabel}
                        </span>
                        <span className="pointer-events-none absolute -top-5 right-0 whitespace-nowrap font-mono-num text-[10.5px] text-[var(--muted)]">
                          Reserve {provider.weeklyQuota.interactiveReserveLabel}
                        </span>

                        <div
                          role="progressbar"
                          aria-label={`${provider.name} weekly quota including 20% interactive reserve`}
                          aria-valuenow={provider.weeklyQuota.usedTokens}
                          aria-valuemin={0}
                          aria-valuemax={provider.weeklyQuota.totalLimitTokens}
                          className="relative h-3.5 w-full overflow-hidden rounded-[var(--radius-sm)] bg-[var(--panel-muted)]"
                        >
                          <div
                            className="reserve-hatch absolute inset-y-0 right-0 border-l border-dashed border-[var(--line-strong)]"
                            style={{ width: `${geom.reservePct}%` }}
                            aria-hidden="true"
                          />
                          <div
                            className={`h-full ${weeklyFillClass}`}
                            style={{ width: `${geom.usedPct}%` }}
                          />
                          <div
                            className="absolute inset-y-0 w-[2px] -translate-x-1/2 bg-[var(--warning-fill)] shadow-[0_0_0_1px_var(--marker-shadow)]"
                            style={{ left: `${geom.pacePct}%` }}
                            aria-hidden="true"
                          />
                          <div
                            className="absolute inset-y-0 w-[1.5px] -translate-x-1/2 bg-[var(--text-soft)]/70"
                            style={{ left: `${geom.agentCapPct}%` }}
                            aria-hidden="true"
                          />
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-[var(--muted)]">
                      <span className="font-mono-num">
                        Pace line: {provider.weeklyQuota.paceAllowanceLabel} (
                        {provider.weeklyQuota.paceRuleLabel})
                      </span>
                      <span className="font-mono-num">
                        20% interactive reserve ({provider.weeklyQuota.interactiveReserveLabel})
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Action Footer */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] px-5 py-3 text-[12px]">
                {isClaude ? (
                  <>
                    <span className="text-[var(--muted)]">
                      {isDecided
                        ? `Policy recorded by ${paceDecision.actor} at ${paceDecision.decidedAt}`
                        : '1.24M / 1.04M pace exceeded · Operator action required'}
                    </span>
                    <button
                      type="button"
                      onClick={onOpenPaceDecision}
                      className={`inline-flex items-center gap-1.5 rounded-[var(--radius-md)] px-3 py-1.5 text-[12px] font-semibold whitespace-nowrap transition-colors ${
                        isDecided
                          ? 'border border-[var(--accent-line)] bg-[var(--accent-surface)] text-[var(--accent-text)]'
                          : 'bg-[var(--accent-fill)] text-[var(--accent-contrast)] hover:opacity-90'
                      }`}
                    >
                      {isDecided ? 'Review decision' : 'Open pace decision'}
                      <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </>
                ) : (
                  <>
                    <span className="text-[var(--warning-text)]">
                      5-hour window full · Self-resolving timed wait until 15:00:00 UTC
                    </span>
                    <span className="text-[var(--muted)]">No approval needed</span>
                  </>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}
