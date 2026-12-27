import React, { useState } from 'react';
import { ArrowUpRight, CheckCircle2, Clock } from 'lucide-react';
import type {
  PaceDecisionRecord,
  PaceOptionId,
  PendingDecision,
  PendingDecisionKind,
} from '../../types/budgets';
import type { DecisionsSubTab } from '../../types/ui';
import { CLAUDE_PACE_OPTIONS } from '../../data/budgetsData';
import { OutcomeNotice } from '../OutcomeNotice';

interface DecisionsViewProps {
  decisions: PendingDecision[];
  activeTab: DecisionsSubTab;
  onTabChange: (tab: DecisionsSubTab) => void;
  paceDecision: PaceDecisionRecord | null;
  selectedOption: PaceOptionId;
  actor: string;
  reason: string;
  errorNotice: { title: string; message: string } | null;
  actorInputRef: React.RefObject<HTMLInputElement | null>;
  onSelectOption: (optionId: PaceOptionId) => void;
  onActorChange: (value: string) => void;
  onReasonChange: (value: string) => void;
  onSubmitPaceDecision: (e: React.FormEvent) => void;
  onOpenTaskPreview: (route: string) => void;
  onResetPaceDecision: () => void;
}

const KIND_FILTERS: Array<{ id: 'all' | PendingDecisionKind; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'budget-approval', label: 'Budget approval' },
  { id: 'weekly-pace', label: 'Weekly pace' },
  { id: 'task-gate', label: 'Task gate' },
];

export function DecisionsView({
  decisions,
  activeTab,
  onTabChange,
  paceDecision,
  selectedOption,
  actor,
  reason,
  errorNotice,
  actorInputRef,
  onSelectOption,
  onActorChange,
  onReasonChange,
  onSubmitPaceDecision,
  onOpenTaskPreview,
  onResetPaceDecision,
}: DecisionsViewProps) {
  const [kindFilter, setKindFilter] = useState<'all' | PendingDecisionKind>('all');

  const filteredDecisions =
    kindFilter === 'all'
      ? decisions
      : decisions.filter((d) => d.kind === kindFilter);

  return (
    <div className="stage-enter space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-[24px] font-bold tracking-tight text-[var(--text)] [text-wrap:balance]">
            Decisions &amp; pace policy
          </h1>
          <p className="mt-1 text-[13.5px] text-[var(--muted)]">
            Provider-wide pace gates stay visible across all project filters.
          </p>
        </div>

        {/* Main Sub-tabs */}
        <div
          role="tablist"
          aria-label="Decisions sections"
          className="inline-flex self-start items-center rounded-[var(--radius-md)] bg-[var(--panel-muted)] p-1"
        >
          <button
            role="tab"
            type="button"
            aria-selected={activeTab === 'queue'}
            onClick={() => onTabChange('queue')}
            className={`rounded-[var(--radius-sm)] px-3 py-1.5 text-[12px] font-medium whitespace-nowrap transition-colors ${
              activeTab === 'queue'
                ? 'bg-[var(--panel)] text-[var(--text)] shadow-xs'
                : 'text-[var(--muted)] hover:text-[var(--text)]'
            }`}
          >
            Pending queue ({decisions.length})
          </button>
          <button
            role="tab"
            type="button"
            aria-selected={activeTab === 'pace'}
            onClick={() => onTabChange('pace')}
            className={`rounded-[var(--radius-sm)] px-3 py-1.5 text-[12px] font-medium whitespace-nowrap transition-colors ${
              activeTab === 'pace'
                ? 'bg-[var(--panel)] text-[var(--text)] shadow-xs'
                : 'text-[var(--muted)] hover:text-[var(--text)]'
            }`}
          >
            Weekly pace {paceDecision ? '(Decided)' : '(Action needed)'}
          </button>
        </div>
      </div>

      {activeTab === 'queue' ? (
        <section className="rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel)] overflow-hidden">
          {/* Sub-filter toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] px-4 py-3 sm:px-5">
            <div className="flex flex-wrap items-center gap-1">
              {KIND_FILTERS.map((f) => {
                const active = kindFilter === f.id;
                return (
                  <button
                    key={f.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => setKindFilter(f.id)}
                    className={`rounded-[var(--radius-sm)] px-2.5 py-1 text-[12px] font-medium transition-colors whitespace-nowrap ${
                      active
                        ? 'bg-[var(--accent-surface)] text-[var(--accent-text)]'
                        : 'text-[var(--muted)] hover:bg-[var(--panel-muted)] hover:text-[var(--text)]'
                    }`}
                  >
                    {f.label}
                  </button>
                );
              })}
            </div>
            <span className="font-mono-num text-[12px] text-[var(--muted)]">
              {filteredDecisions.length} {filteredDecisions.length === 1 ? 'item' : 'items'}
            </span>
          </div>

          <div className="table-scroll">
            <table className="w-full min-w-[660px] border-collapse text-left text-[13px]">
              <thead>
                <tr className="border-b border-[var(--line)] text-[11.5px] font-medium text-[var(--muted)]">
                  <th scope="col" className="px-5 py-2.5 whitespace-nowrap">Kind</th>
                  <th scope="col" className="min-w-[240px] px-4 py-2.5">Decision &amp; reason</th>
                  <th scope="col" className="px-4 py-2.5 whitespace-nowrap">Scope</th>
                  <th scope="col" className="px-4 py-2.5 whitespace-nowrap">Waiting</th>
                  <th scope="col" className="px-5 py-2.5 text-right whitespace-nowrap">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--line)]">
                {filteredDecisions.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-5 py-8 text-center text-[13px] text-[var(--muted)]">
                      No pending decisions match this filter.
                    </td>
                  </tr>
                ) : (
                  filteredDecisions.map((decision) => {
                    const isPaceResolved =
                      decision.kind === 'weekly-pace' && paceDecision !== null;
                    return (
                      <tr
                        key={decision.id}
                        className="transition-colors hover:bg-[var(--panel-muted)]/45"
                      >
                        <td className="px-5 py-3.5 align-top whitespace-nowrap">
                          <span
                            className={`text-[12px] font-semibold ${
                              isPaceResolved
                                ? 'text-[var(--accent-text)]'
                                : decision.kind === 'weekly-pace'
                                  ? 'text-[var(--warning-text)]'
                                  : 'text-[var(--text-soft)]'
                            }`}
                          >
                            {isPaceResolved ? 'Decided' : decision.kindLabel}
                          </span>
                        </td>
                        <td className="px-4 py-3.5 align-top">
                          <div className="font-semibold text-[var(--text)]">
                            {decision.title}
                          </div>
                          <p className="mt-0.5 text-[12px] leading-snug text-[var(--muted)]">
                            {isPaceResolved
                              ? `Decided: ${paceDecision.optionLabel} by ${paceDecision.actor}.`
                              : decision.reason}
                          </p>
                          <div className="mt-1 font-mono-num text-[11px] text-[var(--muted)]">
                            Requested {decision.requestedAt}
                          </div>
                        </td>
                        <td className="px-4 py-3.5 align-top font-mono text-[12px] text-[var(--text-soft)] whitespace-nowrap">
                          {decision.scope}
                        </td>
                        <td className="px-4 py-3.5 align-top font-mono-num text-[12px] text-[var(--text-soft)] whitespace-nowrap">
                          <span className="inline-flex items-center gap-1">
                            <Clock className="h-3.5 w-3.5 text-[var(--muted)]" aria-hidden="true" />
                            {isPaceResolved ? 'Decided' : decision.waitingLabel}
                          </span>
                        </td>
                        <td className="px-5 py-3.5 text-right align-top whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => {
                              if (decision.actionType === 'pace-decision') {
                                onTabChange('pace');
                              } else {
                                onOpenTaskPreview(decision.actionTarget);
                              }
                            }}
                            className="inline-flex items-center gap-1 rounded-[var(--radius-md)] border border-[var(--line-strong)] bg-[var(--panel)] px-3 py-1.5 text-[12px] font-medium text-[var(--accent-text)] transition-colors hover:border-[var(--accent)] hover:bg-[var(--accent-surface)]"
                          >
                            {decision.actionLabel}
                            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>
      ) : (
        /* Focused Weekly Pace Decision Form (#pace-decision-claude-code) */
        <section
          id="pace-decision-claude-code"
          className="max-w-3xl rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel)] p-5 sm:p-6 space-y-5"
        >
          <div className="flex flex-wrap items-start justify-between gap-2 border-b border-[var(--line)] pb-4">
            <div>
              <h2 className="text-[17px] font-bold text-[var(--text)]">
                Weekly pace decision — <span className="font-mono">claude-code</span>
              </h2>
              <p className="mt-1 font-mono-num text-[12px] text-[var(--muted)]">
                1.24M / 1.04M weekly pace allowance · Measured at 2026-12-16 11:56:00 UTC
              </p>
            </div>
            <span
              className={`text-[12px] font-semibold ${
                paceDecision ? 'text-[var(--accent-text)]' : 'text-[var(--danger-text)]'
              }`}
            >
              {paceDecision ? `Decided: ${paceDecision.optionLabel}` : 'Approval required'}
            </span>
          </div>

          {paceDecision ? (
            <div className="space-y-4">
              <OutcomeNotice
                tone="success"
                title={`Weekly pace decision recorded: ${paceDecision.optionLabel}`}
                body={`Supervisor "${paceDecision.actor}" recorded this policy at ${paceDecision.decidedAt}.${
                  paceDecision.reason
                    ? ` Reason: ${
                        /[.!?]$/.test(paceDecision.reason.trim())
                          ? paceDecision.reason.trim()
                          : `${paceDecision.reason.trim()}.`
                      }`
                    : ' No optional reason provided.'
                } The claude-code Approval required badge has been cleared.`}
              />
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--line)] pt-4 text-[12.5px] text-[var(--muted)]">
                <span>5-hour window and 20% interactive reserve remain enforced.</span>
                <button
                  type="button"
                  onClick={onResetPaceDecision}
                  className="rounded-[var(--radius-md)] border border-[var(--line-strong)] bg-[var(--panel)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-soft)] hover:border-[var(--accent)] hover:text-[var(--accent-text)]"
                >
                  Reset pace decision
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={onSubmitPaceDecision} noValidate className="space-y-5">
              {errorNotice ? (
                <OutcomeNotice
                  tone="danger"
                  title={errorNotice.title}
                  body={errorNotice.message}
                />
              ) : null}

              <fieldset className="space-y-2.5">
                <legend className="text-[12.5px] font-semibold text-[var(--text)]">
                  Choose weekly pace action (4 options)
                </legend>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  {CLAUDE_PACE_OPTIONS.map((option) => {
                    const checked = selectedOption === option.id;
                    return (
                      <label
                        key={option.id}
                        className={`flex cursor-pointer items-start gap-2.5 rounded-[var(--radius-md)] border p-3.5 transition-colors ${
                          checked
                            ? 'border-[var(--accent)] bg-[var(--accent-surface)]'
                            : 'border-[var(--line)] bg-[var(--bg)]/50 hover:border-[var(--line-strong)]'
                        }`}
                      >
                        <input
                          type="radio"
                          name="claude-pace-option"
                          value={option.id}
                          checked={checked}
                          onChange={() => onSelectOption(option.id)}
                          className="mt-0.5 h-4 w-4 shrink-0 appearance-none rounded-full border border-[var(--line-strong)] bg-[var(--panel)] transition checked:border-[var(--accent)] checked:bg-[var(--accent)] checked:shadow-[inset_0_0_0_3px_var(--panel)]"
                        />
                        <span className="min-w-0">
                          <span className="block text-[13px] font-semibold text-[var(--text)]">
                            {option.label}
                          </span>
                          <span className="mt-0.5 block text-[12px] leading-snug text-[var(--muted)]">
                            {option.description}
                          </span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              </fieldset>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="pace-supervisor-actor"
                    className="mb-1.5 block text-[12px] font-medium text-[var(--text-soft)]"
                  >
                    Supervisor <span className="text-[var(--danger-text)]">*</span>
                  </label>
                  <input
                    ref={actorInputRef}
                    id="pace-supervisor-actor"
                    name="supervisor"
                    type="text"
                    required
                    value={actor}
                    onChange={(e) => onActorChange(e.target.value)}
                    className="w-full rounded-[var(--radius-md)] border border-[var(--line-strong)] bg-[var(--bg)] px-3 py-2 font-mono text-[13px] text-[var(--text)] transition focus:border-[var(--accent)]"
                  />
                </div>
                <div>
                  <label
                    htmlFor="pace-decision-reason"
                    className="mb-1.5 block text-[12px] font-medium text-[var(--text-soft)]"
                  >
                    Reason <span className="font-normal text-[var(--muted)]">(optional)</span>
                  </label>
                  <input
                    id="pace-decision-reason"
                    name="reason"
                    type="text"
                    value={reason}
                    onChange={(e) => onReasonChange(e.target.value)}
                    placeholder="Optional operator note"
                    className="w-full rounded-[var(--radius-md)] border border-[var(--line-strong)] bg-[var(--bg)] px-3 py-2 text-[13px] text-[var(--text)] placeholder:text-[var(--muted)]/70 transition focus:border-[var(--accent)]"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--line)] pt-4">
                <span className="text-[12px] text-[var(--muted)]">
                  Applies immediately to{' '}
                  <span className="font-mono text-[var(--text-soft)]">claude-code</span>
                </span>
                <button
                  type="submit"
                  className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] bg-[var(--accent-fill)] px-4 py-2 text-[13px] font-semibold text-[var(--accent-contrast)] transition hover:opacity-90"
                >
                  <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                  Record pace decision
                </button>
              </div>
            </form>
          )}
        </section>
      )}
    </div>
  );
}
