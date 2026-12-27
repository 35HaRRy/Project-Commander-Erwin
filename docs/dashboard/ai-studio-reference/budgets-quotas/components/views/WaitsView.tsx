import { ArrowUpRight, CheckCircle2, Clock, ShieldAlert } from 'lucide-react';
import type { BlockedReservation, PaceDecisionRecord } from '../../types/budgets';
import type { WaitsSubTab } from '../../types/ui';
import { filterReservationsByClass } from '../../utils/budgetsLogic';

interface WaitsViewProps {
  reservations: BlockedReservation[];
  activeTab: WaitsSubTab;
  onTabChange: (tab: WaitsSubTab) => void;
  selectedReservationId: string | null;
  onSelectReservation: (id: string) => void;
  onOpenTaskPreview: (route: string) => void;
  onOpenPaceDecision: () => void;
  paceDecision: PaceDecisionRecord | null;
}

export function WaitsView({
  reservations,
  activeTab,
  onTabChange,
  selectedReservationId,
  onSelectReservation,
  onOpenTaskPreview,
  onOpenPaceDecision,
  paceDecision,
}: WaitsViewProps) {
  const approvalCount = reservations.filter(
    (r) => r.classification === 'approval-required'
  ).length;
  const timedCount = reservations.filter(
    (r) => r.classification === 'timed-wait'
  ).length;

  const visible = filterReservationsByClass(reservations, activeTab);
  const selected =
    visible.find((item) => item.id === selectedReservationId) ?? visible[0] ?? null;

  const tabs: Array<{ id: WaitsSubTab; label: string; count: number }> = [
    { id: 'all', label: 'All waits', count: reservations.length },
    { id: 'approval-required', label: 'Approval required', count: approvalCount },
    { id: 'timed-wait', label: 'Timed wait', count: timedCount },
  ];

  return (
    <div className="stage-enter space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-[24px] font-bold tracking-tight text-[var(--text)] [text-wrap:balance]">
            Blocked reservations &amp; waits
          </h1>
          <p className="mt-1 text-[13.5px] text-[var(--muted)]">
            Separate self-resolving Timed waits from blocks requiring human approval.
          </p>
        </div>

        {/* Wait Class Sub-tabs */}
        <div
          role="tablist"
          aria-label="Filter waits by classification"
          className="inline-flex self-start flex-wrap items-center rounded-[var(--radius-md)] bg-[var(--panel-muted)] p-1"
        >
          {tabs.map((tab) => {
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
                {tab.label} ({tab.count})
              </button>
            );
          })}
        </div>
      </div>

      {/* Master-Detail Split */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] items-start">
        {/* Left List */}
        <section className="rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel)] overflow-hidden">
          {visible.length === 0 ? (
            <div className="px-5 py-10 text-center text-[13px] text-[var(--muted)]">
              No blocked reservations in this category for the current project filter.
            </div>
          ) : (
            <div className="divide-y divide-[var(--line)]">
              {visible.map((item) => {
                const isSelected = selected?.id === item.id;
                const isPaceResolved =
                  item.id === 'res-alpha-101' && paceDecision !== null;
                const isTimed = item.classification === 'timed-wait';

                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => onSelectReservation(item.id)}
                    className={`flex w-full items-start justify-between gap-3 px-5 py-4 text-left transition-colors ${
                      isSelected
                        ? 'bg-[var(--accent-surface)]/70'
                        : 'hover:bg-[var(--panel-muted)]/50'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="font-mono text-[13.5px] font-bold text-[var(--text)]">
                          {item.jiraKey}
                        </span>
                        <span className="font-mono text-[11.5px] text-[var(--muted)]">
                          {item.projectKey} · Run {item.run} · Step {item.stepNumber} ({item.stepName})
                        </span>
                      </div>
                      <div className="mt-1 text-[13px] font-medium text-[var(--text-soft)]">
                        {item.reasonTitle}
                      </div>
                      <div className="mt-0.5 text-[12px] text-[var(--muted)]">
                        {item.reasonMeta} · <span className="font-mono">{item.accountOrProvider}</span>
                      </div>
                    </div>

                    <div className="shrink-0 text-right">
                      <span
                        className={`text-[11.5px] font-semibold whitespace-nowrap ${
                          isPaceResolved
                            ? 'text-[var(--accent-text)]'
                            : isTimed
                              ? 'text-[var(--warning-text)]'
                              : 'text-[var(--danger-text)]'
                        }`}
                      >
                        {isPaceResolved
                          ? `Decided`
                          : item.classificationLabel}
                      </span>
                      <div className="mt-1 font-mono-num text-[11px] text-[var(--muted)]">
                        {isSelected ? 'Inspecting' : 'Select →'}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* Right Detail Inspector */}
        {selected ? (
          <aside
            aria-label="Reservation inspector"
            className="rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel)] p-5 space-y-4 lg:sticky lg:top-20"
          >
            {(() => {
              const isPaceResolved =
                selected.id === 'res-alpha-101' && paceDecision !== null;
              const isTimed = selected.classification === 'timed-wait';
              const bannerTone = isPaceResolved
                ? 'border-[var(--accent-line)] bg-[var(--accent-surface)] text-[var(--accent-text)]'
                : isTimed
                  ? 'border-[var(--warning-line)] bg-[var(--warning-surface)] text-[var(--warning-text)]'
                  : 'border-[var(--danger-line)] bg-[var(--danger-surface)] text-[var(--danger-text)]';
              return (
                <>
                  <div className={`flex items-start gap-2 rounded-[var(--radius-md)] border px-3 py-2.5 text-[12px] font-medium ${bannerTone}`}>
                    {isPaceResolved ? (
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                    ) : isTimed ? (
                      <Clock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                    ) : (
                      <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                    )}
                    <span>
                      {isPaceResolved
                        ? `Weekly pace decided (${paceDecision.optionLabel}) — review policy in Decisions.`
                        : selected.inspectorBannerText}
                    </span>
                  </div>

                  <div>
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <h2 className="font-mono text-[16px] font-bold text-[var(--text)]">
                        {selected.jiraKey}
                      </h2>
                      <span className="font-mono text-[11.5px] text-[var(--muted)]">
                        {selected.projectKey} · Run {selected.run} · Step {selected.stepNumber} ({selected.stepName})
                      </span>
                    </div>
                    <p className="mt-2 text-[13px] leading-relaxed text-[var(--text-soft)]">
                      {selected.summary}
                    </p>
                  </div>

                  <dl className="divide-y divide-[var(--line)] border-y border-[var(--line)] text-[12.5px]">
                    <div className="flex items-center justify-between gap-3 py-2.5">
                      <dt className="text-[var(--muted)]">Axis</dt>
                      <dd className="font-mono font-medium text-[var(--text)]">{selected.axisLabel}</dd>
                    </div>
                    <div className="flex items-center justify-between gap-3 py-2.5">
                      <dt className="text-[var(--muted)]">{selected.metricPrimaryLabel}</dt>
                      <dd className="font-mono-num font-semibold text-[var(--text)]">
                        {selected.metricPrimaryValue}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-3 py-2.5">
                      <dt className="text-[var(--muted)]">{selected.metricSecondaryLabel}</dt>
                      <dd className="font-mono-num text-[var(--text-soft)]">
                        {selected.metricSecondaryValue}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-3 py-2.5">
                      <dt className="text-[var(--muted)]">Recorded</dt>
                      <dd className="font-mono-num text-[var(--text-soft)]">{selected.recordedAt}</dd>
                    </div>
                    <div className="flex items-center justify-between gap-3 py-2.5">
                      <dt className="text-[var(--muted)]">Provider / billing</dt>
                      <dd className="font-mono text-[var(--text-soft)]">
                        {selected.providerSlug} · {selected.billing}
                      </dd>
                    </div>
                  </dl>

                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() => {
                        if (selected.actionType === 'pace-decision') {
                          onOpenPaceDecision();
                        } else {
                          onOpenTaskPreview(selected.actionTarget);
                        }
                      }}
                      className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] bg-[var(--accent-fill)] px-4 py-2 text-[12.5px] font-semibold text-[var(--accent-contrast)] transition hover:opacity-90"
                    >
                      {selected.inspectorActionLabel}
                      <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </>
              );
            })()}
          </aside>
        ) : null}
      </div>
    </div>
  );
}
