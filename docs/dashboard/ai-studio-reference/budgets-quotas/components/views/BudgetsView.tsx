import type { BudgetAccount } from '../../types/budgets';
import type { BudgetsSubTab } from '../../types/ui';
import { filterAccountsByScope, formatUsd } from '../../utils/budgetsLogic';

interface BudgetsViewProps {
  accounts: BudgetAccount[];
  activeTab: BudgetsSubTab;
  onTabChange: (tab: BudgetsSubTab) => void;
}

export function BudgetsView({
  accounts,
  activeTab,
  onTabChange,
}: BudgetsViewProps) {
  const attentionCount = accounts.filter(
    (a) => a.status === 'Exhausted' || a.status === 'Buffer reached'
  ).length;
  const visible = filterAccountsByScope(accounts, activeTab);

  const tabs: Array<{ id: BudgetsSubTab; label: string }> = [
    { id: 'all', label: `All (${accounts.length})` },
    { id: 'attention', label: `Attention (${attentionCount})` },
    { id: 'global', label: 'Global' },
    { id: 'project', label: 'Projects' },
    { id: 'task', label: 'Tasks' },
  ];

  return (
    <div className="stage-enter space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-[24px] font-bold tracking-tight text-[var(--text)] [text-wrap:balance]">
            Budget hierarchy &amp; balances
          </h1>
          <p className="mt-1 text-[13.5px] text-[var(--muted)]">
            Global, project, and Task spend with subscription / API-equivalent split and buffer status.
          </p>
        </div>

        {/* Scope Sub-tabs */}
        <div
          role="tablist"
          aria-label="Filter budget accounts by scope"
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
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Data Table */}
      <section className="rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel)] overflow-hidden">
        <div className="table-scroll">
          <table className="w-full min-w-[780px] border-collapse text-left text-[13px]">
            <thead>
              <tr className="border-b border-[var(--line)] text-[11.5px] font-medium text-[var(--muted)]">
                <th scope="col" className="px-5 py-3">Account</th>
                <th scope="col" className="px-4 py-3 text-right">Spent (Sub · API)</th>
                <th scope="col" className="px-4 py-3 text-right">Reserved</th>
                <th scope="col" className="px-4 py-3 text-right">Remaining / Limit</th>
                <th scope="col" className="px-4 py-3">Utilization</th>
                <th scope="col" className="px-4 py-3">Buffer</th>
                <th scope="col" className="px-5 py-3 text-right">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--line)]">
              {visible.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-5 py-10 text-center text-[13px] text-[var(--muted)]">
                    No budget accounts match this scope filter.
                  </td>
                </tr>
              ) : (
                visible.map((acct) => {
                  const isExhausted = acct.status === 'Exhausted';
                  const isBuffer = acct.status === 'Buffer reached';
                  const indentClass =
                    activeTab !== 'all'
                      ? ''
                      : acct.scope === 'global'
                        ? ''
                        : acct.scope === 'project'
                          ? 'pl-4'
                          : 'pl-8';
                  const barColor = isExhausted
                    ? 'bg-[var(--danger-fill)]'
                    : isBuffer
                      ? 'bg-[var(--warning-fill)]'
                      : 'bg-[var(--success-fill)]';
                  const statusColor = isExhausted
                    ? 'text-[var(--danger-text)]'
                    : isBuffer
                      ? 'text-[var(--warning-text)]'
                      : 'text-[var(--success-text)]';

                  return (
                    <tr
                      key={acct.id}
                      className={`transition-colors ${
                        isExhausted
                          ? 'bg-[var(--danger-surface)]/55 hover:bg-[var(--danger-surface)]/80'
                          : isBuffer
                            ? 'bg-[var(--warning-surface)]/55 hover:bg-[var(--warning-surface)]/80'
                            : 'hover:bg-[var(--panel-muted)]/45'
                      }`}
                    >
                      <td className="px-5 py-3.5 align-middle">
                        <div className={indentClass}>
                          <div className="flex items-center gap-2 whitespace-nowrap">
                            <span className="font-mono font-semibold text-[var(--text)]">
                              {acct.accountId}
                            </span>
                            <span className="text-[11px] text-[var(--muted)]">
                              {acct.scope}
                            </span>
                          </div>
                          {acct.parentAccountId ? (
                            <div className="mt-0.5 font-mono text-[11px] text-[var(--muted)] whitespace-nowrap">
                              Parent: {acct.parentAccountId}
                            </div>
                          ) : null}
                        </div>
                      </td>

                      <td className="px-4 py-3.5 text-right align-middle">
                        <div className="font-mono-num font-semibold text-[var(--text)]">
                          {formatUsd(acct.spent.total)}
                        </div>
                        <div className="font-mono-num text-[11px] text-[var(--muted)] whitespace-nowrap">
                          Sub {formatUsd(acct.spent.subscription)} · API {formatUsd(acct.spent.api)}
                        </div>
                      </td>

                      <td className="px-4 py-3.5 text-right align-middle font-mono-num text-[var(--text-soft)]">
                        {formatUsd(acct.reserved)}
                      </td>

                      <td className="px-4 py-3.5 text-right align-middle">
                        <div
                          className={`font-mono-num font-semibold ${
                            isExhausted
                              ? 'text-[var(--danger-text)]'
                              : isBuffer
                                ? 'text-[var(--warning-text)]'
                                : 'text-[var(--text)]'
                          }`}
                        >
                          {formatUsd(acct.remaining)}
                        </div>
                        <div className="font-mono-num text-[11px] text-[var(--muted)]">
                          of {formatUsd(acct.limit)}
                        </div>
                      </td>

                      <td className="px-4 py-3.5 align-middle">
                        <div className="flex min-w-[116px] items-center gap-2.5">
                          <div
                            role="progressbar"
                            aria-label={`${acct.accountId} budget used`}
                            aria-valuenow={acct.usedPercent}
                            aria-valuemin={0}
                            aria-valuemax={100}
                            className="h-2 flex-1 overflow-hidden rounded-[var(--radius-full)] bg-[var(--panel-muted)]"
                          >
                            <div
                              className={`h-full ${barColor}`}
                              style={{ width: `${acct.usedPercent}%` }}
                            />
                          </div>
                          <span className="w-9 shrink-0 text-right font-mono-num text-[11.5px] font-semibold text-[var(--text-soft)]">
                            {acct.usedPercent}%
                          </span>
                        </div>
                      </td>

                      <td className="px-4 py-3.5 align-middle font-mono-num text-[12px] text-[var(--text-soft)] whitespace-nowrap">
                        {acct.bufferLabel}
                      </td>

                      <td className={`px-5 py-3.5 text-right align-middle text-[12px] font-semibold whitespace-nowrap ${statusColor}`}>
                        {acct.status}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
