import { ExternalLink, GitPullRequest, ShieldCheck } from 'lucide-react';
import type { RoutingPrRecord } from '../../types/agents';

interface HistoryViewProps {
  routingPrs: RoutingPrRecord[];
}

export function HistoryView({ routingPrs }: HistoryViewProps) {
  return (
    <div className="stage-enter space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-2 border-b border-[var(--line)] pb-5">
        <h2 className="text-[22px] font-bold tracking-tight text-[var(--text)]">
          Routing PR history
        </h2>
        <p className="text-[13px] text-[var(--muted)]">
          Audit trail of role assignment change requests, approval markers, and activation timings.
        </p>
      </div>

      {/* History Table */}
      <div className="overflow-hidden rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel)]">
        {routingPrs.length === 0 ? (
          <div className="px-6 py-12 text-center text-[13px] text-[var(--muted)]">
            No routing PR history recorded yet.
          </div>
        ) : (
          <div className="table-scroll">
            <table className="w-full min-w-[880px] border-collapse text-left text-[12.5px]">
              <thead>
                <tr className="border-b border-[var(--line)] bg-[var(--panel-subtle, #131d33)] text-[11.5px] font-medium text-[var(--muted)]">
                  <th scope="col" className="px-4 py-3">Scope &amp; Status</th>
                  <th scope="col" className="px-3 py-3">Summary</th>
                  <th scope="col" className="px-3 py-3">Pull request</th>
                  <th scope="col" className="px-3 py-3">Takes effect / Timing</th>
                  <th scope="col" className="px-4 py-3 text-right">Created</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--line)]">
                {routingPrs.map((pr) => {
                  const isActive = pr.status === 'active';
                  return (
                    <tr key={pr.id} className="hover:bg-[var(--panel-hover)] transition duration-150">
                      <td className="px-4 py-3.5 align-top whitespace-nowrap">
                        <div className="font-mono font-semibold text-[var(--text)]">
                          {pr.scope}
                        </div>
                        <div className="mt-1">
                          {isActive ? (
                            <span className="inline-flex items-center gap-1.5 font-medium text-[var(--success-text)]">
                              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>active (approved by {pr.approvedBy})</span>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1.5 font-medium text-[var(--warning-text)]">
                              <span className="h-2 w-2 rounded-full bg-[var(--warning-fill)] animate-pulse" aria-hidden="true" />
                              <span>pending-approval</span>
                            </span>
                          )}
                        </div>
                      </td>

                      <td className="px-3 py-3.5 align-top font-mono text-[12px] text-[var(--text-soft)]">
                        {pr.summaryText}
                      </td>

                      <td className="px-3 py-3.5 align-top whitespace-nowrap">
                        <a
                          href={pr.prUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 font-mono font-semibold text-[var(--pr-text)] hover:underline"
                        >
                          <span>#{pr.prNumber}</span>
                          <ExternalLink className="h-3 w-3" aria-hidden="true" />
                        </a>
                        <div className="mt-0.5 text-[11.5px] text-[var(--muted)] truncate max-w-xs">
                          {pr.prTitle}
                        </div>
                      </td>

                      <td className="px-3 py-3.5 align-top text-[11.5px] text-[var(--muted)] max-w-xs">
                        {pr.takesEffectText}
                      </td>

                      <td className="px-4 py-3.5 text-right align-top font-mono-num text-[11px] text-[var(--muted)] whitespace-nowrap">
                        {pr.createdAt}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
