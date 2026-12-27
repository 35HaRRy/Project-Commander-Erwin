import { ArrowRight, ExternalLink, Settings2 } from 'lucide-react';
import type { ProjectFilter, RoutingProposal } from '../../types/reports';
import { getRoutingSettingsRoute } from '../../utils/reportsLogic';

interface ProposalViewProps {
  proposal: RoutingProposal;
  projectFilter: ProjectFilter;
  onOpenProposalPr: () => void;
  onOpenRoutingSettings: () => void;
}

export function ProposalView({
  proposal,
  projectFilter,
  onOpenProposalPr,
  onOpenRoutingSettings,
}: ProposalViewProps) {
  const settingsRoute = getRoutingSettingsRoute(projectFilter);

  return (
    <div className="view-enter space-y-5 max-w-3xl">
      {/* Header */}
      <div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-[var(--muted)]">
          <span className="font-medium text-[var(--warning-text)]">{proposal.status}</span>
          <span aria-hidden="true">·</span>
          <span className="font-mono-num">Created {proposal.createdAt}</span>
          <span aria-hidden="true">·</span>
          <span className="font-mono-num">Account {proposal.account}</span>
        </div>
        <h1 className="mt-1 text-[22px] font-semibold tracking-tight text-[var(--text)]">
          Proposed routing change — {proposal.month}
        </h1>
        <p className="mt-1 text-[13.5px] leading-relaxed text-[var(--text-soft)]">
          {proposal.summary}
        </p>
      </div>

      {/* Focused Diff Card */}
      <section className="rounded-[var(--radius-xl)] border border-[var(--line)] bg-[var(--panel)] p-5 sm:p-6 space-y-5">
        <div>
          <div className="text-[11.5px] font-medium text-[var(--muted)]">
            Default model transition · {proposal.role}
          </div>
          <div className="mt-2.5 flex flex-wrap items-center gap-3 text-[15px] font-mono-num">
            <span className="font-semibold text-[var(--warning-text)]">
              {proposal.fromModel}
            </span>
            <ArrowRight className="h-4 w-4 text-[var(--muted)]" aria-hidden="true" />
            <span className="font-semibold text-[var(--success-text)]">
              {proposal.toModel}
            </span>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 border-t border-[var(--line)] pt-5 sm:grid-cols-2">
          <div>
            <div className="text-[11.5px] text-[var(--muted)]">Cost impact</div>
            <div className="mt-1 font-mono-num text-[16px] font-semibold text-[var(--success-text)]">
              {proposal.costDeltaSummary}
            </div>
          </div>
          <div>
            <div className="text-[11.5px] text-[var(--muted)]">Quality impact</div>
            <div className="mt-1 font-mono-num text-[16px] font-semibold text-[var(--accent-text)]">
              {proposal.ciDeltaSummary}
            </div>
          </div>
        </div>

        <div className="border-t border-[var(--line)] pt-4 space-y-2 text-[13px]">
          <div>
            <span className="font-medium text-[var(--text)]">Decision rule: </span>
            <span className="text-[var(--text-soft)]">{proposal.reason}</span>
          </div>
          <div className="text-[var(--muted)]">
            Other roles reviewed (keep current):{' '}
            {proposal.keepCurrentRoles.map((r, i) => (
              <span key={r.role}>
                <span className="font-mono-num text-[var(--text-soft)]">
                  {r.role} ({r.providerModel})
                </span>
                {i < proposal.keepCurrentRoles.length - 1 ? ' · ' : ''}
              </span>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 border-t border-[var(--line)] pt-4">
          <button
            type="button"
            onClick={onOpenProposalPr}
            className="inline-flex min-w-0 items-center gap-1.5 rounded-[var(--radius-md)] bg-[var(--accent-fill)] px-4 py-2 text-[12.5px] font-semibold text-[var(--accent-contrast)] transition hover:bg-[var(--accent-fill-hover)]"
          >
            <ExternalLink className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate">{proposal.prTitle}</span>
          </button>
          <button
            type="button"
            onClick={onOpenRoutingSettings}
            className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] border border-[var(--line-strong)] bg-[var(--bg)] px-3.5 py-2 text-[12.5px] font-medium text-[var(--text-soft)] transition hover:border-[var(--accent)] hover:text-[var(--text)] whitespace-nowrap"
          >
            <Settings2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            Open routing settings
          </button>
        </div>

        <div className="font-mono-num text-[11px] text-[var(--muted)] break-all">
          Settings target: {settingsRoute} · Pull request URL: {proposal.prUrl}
        </div>
      </section>
    </div>
  );
}
