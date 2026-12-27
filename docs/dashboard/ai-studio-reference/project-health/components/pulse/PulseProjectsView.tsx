import { LayoutGrid, Table2 } from 'lucide-react';
import type { ProjectFilter, ProjectSummary } from '../../types/health';
import type { ProjectsSubTab } from '../../types/healthWorkspace';
import { computeHealthMetrics } from '../../utils/healthLogic';

interface PulseProjectsViewProps {
  projects: ProjectSummary[];
  projectFilter: ProjectFilter;
  subTab: ProjectsSubTab;
  onSubTabChange: (next: ProjectsSubTab) => void;
  onSelectProject: (next: ProjectFilter) => void;
}

export function PulseProjectsView({
  projects,
  projectFilter,
  subTab,
  onSubTabChange,
  onSelectProject,
}: PulseProjectsViewProps) {
  return (
    <div className="stage-enter space-y-6">
      {/* Header & Layout Sub-Tabs */}
      <div className="flex flex-col gap-4 border-b border-[var(--line)] pb-4 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-[24px] font-bold tracking-tight text-[var(--text)]">
            Projects overview
          </h1>
          <p className="mt-1 text-[13.5px] text-[var(--muted)]">
            Cross-project WIP, attention flags, and delivery rate comparison.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
          {projectFilter !== 'ALL' ? (
            <button
              type="button"
              onClick={() => onSelectProject('ALL')}
              className="rounded-[var(--radius-md)] border border-[var(--accent-line)] bg-[var(--accent-surface)] px-3 py-1.5 text-[12px] font-semibold text-[var(--accent-text)] transition hover:opacity-90 whitespace-nowrap"
            >
              Show all
            </button>
          ) : null}

          <div
            role="tablist"
            aria-label="Projects view mode"
            className="inline-flex items-center gap-1 rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--panel)] p-1"
          >
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'cards'}
              onClick={() => onSubTabChange('cards')}
              className={`inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] px-3 py-1.5 text-[12.5px] transition duration-150 whitespace-nowrap ${
                subTab === 'cards'
                  ? 'bg-[var(--accent-surface)] font-semibold text-[var(--accent-text)]'
                  : 'font-medium text-[var(--muted)] hover:text-[var(--text)]'
              }`}
            >
              <LayoutGrid className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Cards</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subTab === 'compare'}
              onClick={() => onSubTabChange('compare')}
              className={`inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] px-3 py-1.5 text-[12.5px] transition duration-150 whitespace-nowrap ${
                subTab === 'compare'
                  ? 'bg-[var(--accent-surface)] font-semibold text-[var(--accent-text)]'
                  : 'font-medium text-[var(--muted)] hover:text-[var(--text)]'
              }`}
            >
              <Table2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Compare table</span>
            </button>
          </div>
        </div>
      </div>

      {/* Cards View */}
      {subTab === 'cards' ? (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
          {projects.map((project) => {
            const m = computeHealthMetrics(project.key);
            const isSelected = projectFilter === project.key;
            return (
              <article
                key={project.key}
                className={`flex flex-col justify-between rounded-[var(--radius-lg)] border bg-[var(--panel)] p-6 transition duration-150 ${
                  isSelected
                    ? 'border-[var(--accent-line)] ring-1 ring-[var(--accent-line)]'
                    : 'border-[var(--line)] hover:border-[var(--line-strong)]'
                }`}
              >
                <div className="space-y-5">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <div className="flex flex-wrap items-center gap-2 text-[12px] text-[var(--muted)]">
                        <span className="font-mono text-[16px] font-bold text-[var(--text)]">
                          {project.key}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="font-medium text-[var(--success-text)]">
                          {project.lifecycle}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>intake {project.intakeEnabled ? 'enabled' : 'paused'}</span>
                      </div>
                      <div className="mt-1 font-mono text-[12.5px] text-[var(--text-soft)]">
                        {project.repository}
                      </div>
                    </div>

                    {isSelected ? (
                      <button
                        type="button"
                        onClick={() => onSelectProject('ALL')}
                        className="rounded-[var(--radius-md)] bg-[var(--accent-fill)] px-3 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 whitespace-nowrap shrink-0"
                      >
                        Show all
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => onSelectProject(project.key)}
                        className="rounded-[var(--radius-md)] border border-[var(--line-strong)] bg-[var(--bg)] px-3 py-1.5 text-[12px] font-semibold text-[var(--accent-text)] transition hover:border-[var(--accent-line)] hover:bg-[var(--accent-surface)] whitespace-nowrap shrink-0"
                      >
                        Filter {project.key}
                      </button>
                    )}
                  </div>

                  {/* Clean Hairline Metrics inside Card */}
                  <dl className="grid grid-cols-2 gap-x-6 gap-y-4 border-t border-[var(--line)] pt-4 sm:grid-cols-3">
                    <div>
                      <dt className="text-[11.5px] text-[var(--muted)]">Active WIP</dt>
                      <dd className="mt-0.5 font-mono-num text-[20px] font-bold text-[var(--text)]">
                        {m.activeWipCount}
                      </dd>
                      <dd className="font-mono-num text-[11px] text-[var(--muted)]">
                        {m.totalTasks} Tasks · {m.totalRuns} Runs
                      </dd>
                    </div>

                    <div>
                      <dt className="text-[11.5px] text-[var(--muted)]">Waiting / Overdue</dt>
                      <dd className="mt-0.5 font-mono-num text-[20px] font-bold text-[var(--text)]">
                        {m.waitingDecisionsCount}
                      </dd>
                      <dd
                        className={`font-mono-num text-[11px] font-medium ${
                          m.overdueDecisionsCount > 0
                            ? 'text-[var(--danger-text)]'
                            : 'text-[var(--success-text)]'
                        }`}
                      >
                        {m.overdueDecisionsCount} overdue
                      </dd>
                    </div>

                    <div>
                      <dt className="text-[11.5px] text-[var(--muted)]">Stalled</dt>
                      <dd
                        className={`mt-0.5 font-mono-num text-[20px] font-bold ${
                          m.stalledCount > 0
                            ? 'text-[var(--danger-text)]'
                            : 'text-[var(--success-text)]'
                        }`}
                      >
                        {m.stalledCount}
                      </dd>
                      <dd
                        className={`text-[11px] font-medium ${
                          m.stalledCount > 0
                            ? 'text-[var(--danger-text)]'
                            : 'text-[var(--success-text)]'
                        }`}
                      >
                        {m.stalledCount > 0 ? `${m.stalledCount} stalled` : 'On track'}
                      </dd>
                    </div>

                    <div>
                      <dt className="text-[11.5px] text-[var(--muted)]">First-pass CI</dt>
                      <dd className="mt-0.5 font-mono-num text-[18px] font-semibold text-[var(--text)]">
                        {m.firstPassCiPct}%
                      </dd>
                      <dd className="font-mono-num text-[11px] text-[var(--muted)]">
                        {m.firstPassPassedCount} of {m.firstPassVerifiedCount}
                      </dd>
                    </div>

                    <div>
                      <dt className="text-[11.5px] text-[var(--muted)]">Merge rate</dt>
                      <dd className="mt-0.5 font-mono-num text-[18px] font-semibold text-[var(--text)]">
                        {m.mergeRatePct}%
                      </dd>
                      <dd className="font-mono-num text-[11px] text-[var(--muted)]">
                        {m.mergedCount} of {m.completedCount}
                      </dd>
                    </div>

                    <div>
                      <dt className="text-[11.5px] text-[var(--muted)]">Escalations</dt>
                      <dd className="mt-0.5 font-mono-num text-[18px] font-semibold text-[var(--text)]">
                        {m.escalationRatePct}%
                      </dd>
                      <dd className="font-mono-num text-[11px] text-[var(--muted)]">
                        {m.escalatedRunsCount} of {m.totalRuns}
                      </dd>
                    </div>
                  </dl>
                </div>
              </article>
            );
          })}
        </div>
      ) : (
        /* Compare Table View */
        <div className="overflow-hidden rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel)]">
          <div className="table-scroll">
            <table className="w-full min-w-[780px] border-collapse text-left text-[12.5px]">
              <thead>
                <tr className="border-b border-[var(--line)] bg-[var(--panel-subtle)] text-[11.5px] font-medium text-[var(--muted)]">
                  <th scope="col" className="px-4 py-3">Project &amp; Repository</th>
                  <th scope="col" className="px-3 py-3 text-right whitespace-nowrap">Active WIP</th>
                  <th scope="col" className="px-3 py-3 text-right whitespace-nowrap">Waiting / Overdue</th>
                  <th scope="col" className="px-3 py-3 text-right whitespace-nowrap">Stalled</th>
                  <th scope="col" className="px-3 py-3 text-right whitespace-nowrap">First-pass CI</th>
                  <th scope="col" className="px-3 py-3 text-right whitespace-nowrap">Merge rate</th>
                  <th scope="col" className="px-3 py-3 text-right whitespace-nowrap">Escalations</th>
                  <th scope="col" className="px-4 py-3 text-right whitespace-nowrap">Scope</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--line)]">
                {projects.map((project) => {
                  const m = computeHealthMetrics(project.key);
                  const isSelected = projectFilter === project.key;
                  return (
                    <tr
                      key={project.key}
                      className={`transition-colors ${
                        isSelected ? 'bg-[var(--accent-surface)]/45' : 'hover:bg-[var(--panel-hover)]'
                      }`}
                    >
                      <td className="px-4 py-3.5 align-top">
                        <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
                          <span className="font-mono font-bold text-[var(--text)]">
                            {project.key}
                          </span>
                          <span className="text-[var(--line-strong)]" aria-hidden="true">·</span>
                          <span className="font-medium text-[var(--success-text)]">
                            {project.lifecycle}
                          </span>
                          <span className="text-[var(--line-strong)]" aria-hidden="true">·</span>
                          <span className="text-[var(--muted)]">
                            intake {project.intakeEnabled ? 'enabled' : 'paused'}
                          </span>
                        </div>
                        <div className="mt-0.5 font-mono text-[11.5px] text-[var(--text-soft)]">
                          {project.repository}
                        </div>
                      </td>

                      <td className="px-3 py-3.5 text-right align-top font-mono-num whitespace-nowrap">
                        <div className="font-semibold text-[var(--text)]">{m.activeWipCount}</div>
                        <div className="text-[11px] text-[var(--muted)]">
                          {m.totalTasks} Tasks · {m.totalRuns} Runs
                        </div>
                      </td>

                      <td className="px-3 py-3.5 text-right align-top font-mono-num whitespace-nowrap">
                        <div className="font-semibold text-[var(--text)]">{m.waitingDecisionsCount}</div>
                        <div
                          className={`text-[11px] font-medium ${
                            m.overdueDecisionsCount > 0
                              ? 'text-[var(--danger-text)]'
                              : 'text-[var(--success-text)]'
                          }`}
                        >
                          {m.overdueDecisionsCount} overdue
                        </div>
                      </td>

                      <td className="px-3 py-3.5 text-right align-top font-mono-num whitespace-nowrap">
                        <span
                          className={`font-medium ${
                            m.stalledCount > 0
                              ? 'text-[var(--danger-text)]'
                              : 'text-[var(--success-text)]'
                          }`}
                        >
                          {m.stalledCount > 0 ? `${m.stalledCount} stalled` : 'On track'}
                        </span>
                      </td>

                      <td className="px-3 py-3.5 text-right align-top font-mono-num whitespace-nowrap">
                        <div className="font-semibold text-[var(--text)]">{m.firstPassCiPct}%</div>
                        <div className="text-[11px] text-[var(--muted)]">
                          {m.firstPassPassedCount} of {m.firstPassVerifiedCount}
                        </div>
                      </td>

                      <td className="px-3 py-3.5 text-right align-top font-mono-num whitespace-nowrap">
                        <div className="font-semibold text-[var(--text)]">{m.mergeRatePct}%</div>
                        <div className="text-[11px] text-[var(--muted)]">
                          {m.mergedCount} of {m.completedCount}
                        </div>
                      </td>

                      <td className="px-3 py-3.5 text-right align-top font-mono-num whitespace-nowrap">
                        <div className="font-semibold text-[var(--text)]">{m.escalationRatePct}%</div>
                        <div className="text-[11px] text-[var(--muted)]">
                          {m.escalatedRunsCount} of {m.totalRuns}
                        </div>
                      </td>

                      <td className="px-4 py-3.5 text-right align-top whitespace-nowrap">
                        {isSelected ? (
                          <button
                            type="button"
                            onClick={() => onSelectProject('ALL')}
                            className="rounded-[var(--radius-md)] bg-[var(--accent-fill)] px-3 py-1.5 text-[11.5px] font-semibold text-white transition hover:opacity-90"
                          >
                            Show all
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => onSelectProject(project.key)}
                            className="rounded-[var(--radius-md)] border border-[var(--line-strong)] bg-[var(--bg)] px-3 py-1.5 text-[11.5px] font-semibold text-[var(--accent-text)] transition hover:border-[var(--accent-line)] hover:bg-[var(--accent-surface)]"
                          >
                            Filter {project.key}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
