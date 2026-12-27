import { CheckCircle2, ExternalLink } from 'lucide-react';
import type { StalledWorkflow, WaitingDecision } from '../../types/health';
import type { AttentionSubTab } from '../../types/healthWorkspace';
import { PulseGateLabel } from './PulseStatusText';

interface PulseAttentionViewProps {
  decisions: WaitingDecision[];
  stalls: StalledWorkflow[];
  subTab: AttentionSubTab;
  onSubTabChange: (next: AttentionSubTab) => void;
  onOpenDecision: (decision: WaitingDecision) => void;
  onOpenStall: (stall: StalledWorkflow) => void;
}

export function PulseAttentionView({
  decisions,
  stalls,
  subTab,
  onSubTabChange,
  onOpenDecision,
  onOpenStall,
}: PulseAttentionViewProps) {
  const overdueCount = decisions.filter((d) => d.isOverdue).length;
  const totalCount = decisions.length + stalls.length;

  const tabs: Array<{ id: AttentionSubTab; label: string; count: number; urgent?: boolean }> = [
    { id: 'all', label: 'All items', count: totalCount, urgent: overdueCount > 0 || stalls.length > 0 },
    { id: 'decisions', label: 'Decisions', count: decisions.length, urgent: overdueCount > 0 },
    { id: 'stalls', label: 'Stalled', count: stalls.length, urgent: stalls.length > 0 },
  ];

  const showDecisions = subTab === 'all' || subTab === 'decisions';
  const showStalls = subTab === 'all' || subTab === 'stalls';

  return (
    <div className="stage-enter space-y-6">
      {/* Header & Sub-Tabs */}
      <div className="flex flex-col gap-4 border-b border-[var(--line)] pb-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-[24px] font-bold tracking-tight text-[var(--text)]">
            Attention queue
          </h1>
          <p className="mt-1 text-[13.5px] text-[var(--muted)]">
            Human approvals awaiting decision (overdue ≥ 24h) and stalled heartbeat incidents.
          </p>
        </div>

        <div
          role="tablist"
          aria-label="Attention queue categories"
          className="inline-flex items-center gap-1 rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--panel)] p-1 self-start sm:self-auto"
        >
          {tabs.map((tab) => {
            const isActive = subTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                onClick={() => onSubTabChange(tab.id)}
                className={`inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] px-3 py-1.5 text-[12.5px] transition duration-150 whitespace-nowrap ${
                  isActive
                    ? 'bg-[var(--accent-surface)] font-semibold text-[var(--accent-text)]'
                    : 'font-medium text-[var(--muted)] hover:text-[var(--text)]'
                }`}
              >
                <span>{tab.label}</span>
                <span
                  className={`font-mono-num text-[11.5px] ${
                    tab.urgent ? 'text-[var(--danger-text)]' : 'opacity-75'
                  }`}
                >
                  {tab.count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Waiting & Overdue Human Decisions */}
      {showDecisions ? (
        <section aria-label="Waiting & overdue human decisions" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-[14.5px] font-semibold text-[var(--text)]">
              Waiting &amp; overdue human decisions
            </h2>
            <span className="font-mono-num text-[12px] text-[var(--muted)]">
              {overdueCount} overdue · {decisions.length} total
            </span>
          </div>

          {decisions.length === 0 ? (
            <div className="flex items-center gap-2.5 rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel)] px-5 py-6 text-[13px] text-[var(--success-text)]">
              <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>No waiting human decisions in this project scope.</span>
            </div>
          ) : (
            <div className="divide-y divide-[var(--line)] overflow-hidden rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel)]">
              {decisions.map((decision) => (
                <article
                  key={decision.id}
                  className={`flex flex-col gap-4 p-5 transition duration-150 sm:flex-row sm:items-start sm:justify-between ${
                    decision.isOverdue
                      ? 'bg-[var(--danger-surface)]/45 hover:bg-[var(--danger-surface)]/65'
                      : 'hover:bg-[var(--panel-hover)]'
                  }`}
                >
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
                      <span className="font-mono font-bold text-[var(--text)]">
                        {decision.jiraKey}
                      </span>
                      <span className="font-mono text-[var(--muted)]">Run {decision.run}</span>
                      <span className="text-[var(--line-strong)]" aria-hidden="true">·</span>
                      <span className="font-mono text-[var(--text-soft)]">{decision.projectKey}</span>
                      <span className="text-[var(--line-strong)]" aria-hidden="true">·</span>
                      <PulseGateLabel gateKind={decision.gateKind} label={decision.gateLabel} />
                      <span className="text-[var(--line-strong)]" aria-hidden="true">·</span>
                      <span
                        className={`font-semibold ${
                          decision.isOverdue ? 'text-[var(--danger-text)]' : 'text-[var(--warning-text)]'
                        }`}
                      >
                        {decision.slaLabel}
                      </span>
                    </div>

                    <h3 className="text-[15px] font-semibold text-[var(--text)]">
                      {decision.title}
                    </h3>

                    <p className="max-w-2xl text-[13px] leading-relaxed text-[var(--text-soft)]">
                      {decision.reason}
                    </p>

                    <div className="flex flex-wrap items-center gap-2 pt-0.5 font-mono-num text-[11.5px] text-[var(--muted)]">
                      <span>Requested {decision.requestedAt}</span>
                      <span aria-hidden="true">·</span>
                      <span>
                        Elapsed{' '}
                        <strong
                          className={
                            decision.isOverdue ? 'text-[var(--danger-text)]' : 'text-[var(--text-soft)]'
                          }
                        >
                          {decision.elapsedLabel}
                          {decision.elapsedHoursDetail ? ` (${decision.elapsedHoursDetail})` : ''}
                        </strong>
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>Step {decision.currentStep}</span>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center sm:pt-1">
                    <button
                      type="button"
                      onClick={() => onOpenDecision(decision)}
                      className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] bg-[var(--accent-fill)] px-3.5 py-2 text-[12.5px] font-semibold text-white transition duration-150 hover:opacity-90 whitespace-nowrap"
                    >
                      <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>Open Task</span>
                    </button>
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      ) : null}

      {/* Stalled Workflows */}
      {showStalls ? (
        <section aria-label="Stalled workflows" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-[14.5px] font-semibold text-[var(--text)]">
              Stalled workflows
            </h2>
            <span
              className={`text-[12px] font-medium ${
                stalls.length > 0 ? 'text-[var(--danger-text)]' : 'text-[var(--success-text)]'
              }`}
            >
              {stalls.length > 0 ? 'Needs attention' : 'Healthy'}
            </span>
          </div>

          {stalls.length === 0 ? (
            <div className="flex flex-col items-start gap-1.5 rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel)] p-6 sm:flex-row sm:items-center sm:gap-3">
              <CheckCircle2 className="h-5 w-5 shrink-0 text-[var(--success-text)]" aria-hidden="true" />
              <div>
                <div className="text-[14px] font-semibold text-[var(--success-text)]">
                  No active stalls
                </div>
                <p className="text-[13px] text-[var(--muted)]">
                  All active workflows in this scope are reporting healthy heartbeats.
                </p>
              </div>
            </div>
          ) : (
            <div className="divide-y divide-[var(--line)] overflow-hidden rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel)]">
              {stalls.map((stall) => (
                <article
                  key={stall.id}
                  className="flex flex-col gap-4 bg-[var(--danger-surface)]/45 p-5 transition duration-150 hover:bg-[var(--danger-surface)]/65 sm:flex-row sm:items-start sm:justify-between"
                >
                  <div className="min-w-0 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
                      <span className="font-mono font-bold text-[var(--text)]">
                        {stall.jiraKey}
                      </span>
                      <span className="font-mono text-[var(--muted)]">Run {stall.run}</span>
                      <span className="text-[var(--line-strong)]" aria-hidden="true">·</span>
                      <span className="font-mono text-[var(--text-soft)]">{stall.projectKey}</span>
                      <span className="text-[var(--line-strong)]" aria-hidden="true">·</span>
                      <span className="font-semibold text-[var(--danger-text)]">
                        {stall.stallReasonLabel}
                      </span>
                    </div>

                    <p className="max-w-2xl text-[13.5px] leading-relaxed text-[var(--text)]">
                      {stall.detail}
                    </p>

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono-num text-[11.5px] text-[var(--muted)]">
                      <span>{stall.incidentId}</span>
                      <span aria-hidden="true">·</span>
                      <span>{stall.workflowId}</span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {stall.stepName} ({stall.stepHandler})
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 pt-0.5 font-mono-num text-[11.5px] text-[var(--muted)]">
                      <span>
                        Heartbeat age{' '}
                        <strong className="text-[var(--danger-text)]">
                          {stall.heartbeatAgeLabel}
                        </strong>
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>
                        Elapsed <strong className="text-[var(--text-soft)]">{stall.elapsedLabel}</strong>
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>Alerts {stall.alertsCount}</span>
                      <span aria-hidden="true">·</span>
                      <span>First detected {stall.firstDetectedAt}</span>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center sm:pt-1">
                    <button
                      type="button"
                      onClick={() => onOpenStall(stall)}
                      className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] bg-[var(--accent-fill)] px-3.5 py-2 text-[12.5px] font-semibold text-white transition duration-150 hover:opacity-90 whitespace-nowrap"
                    >
                      <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span>Open Task</span>
                    </button>
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>
      ) : null}
    </div>
  );
}
