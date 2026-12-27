import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, X } from 'lucide-react';
import type { HealthTaskPreview } from '../../types/health';
import type { DrawerSubTab } from '../../types/healthWorkspace';
import {
  getAvailableDrawerTabs,
  getDefaultDrawerTab,
} from '../../utils/healthWorkspaceLogic';
import { PulseGateLabel, PulseOutcomeText, PulseStatusLabel } from './PulseStatusText';

interface PulseTaskDrawerProps {
  task: HealthTaskPreview | null;
  onClose: () => void;
}

const TAB_LABELS: Record<DrawerSubTab, string> = {
  overview: 'Overview',
  decision: 'Decision',
  incident: 'Incident',
  delivery: 'Delivery',
};

export function PulseTaskDrawer({ task, onClose }: PulseTaskDrawerProps) {
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const [activeTab, setActiveTab] = useState<DrawerSubTab>('overview');

  useEffect(() => {
    if (!task) return;
    setActiveTab(getDefaultDrawerTab(task));
    const prevFocus = document.activeElement as HTMLElement | null;
    closeBtnRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      prevFocus?.focus();
    };
  }, [task, onClose]);

  if (!task) return null;

  const tabs = getAvailableDrawerTabs(task);
  const currentTab = tabs.includes(activeTab) ? activeTab : tabs[0];

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/55 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="pulse-task-drawer-title"
        onClick={(e) => e.stopPropagation()}
        className="drawer-enter flex h-full w-full max-w-lg flex-col border-l border-[var(--line)] bg-[var(--panel)] shadow-2xl"
      >
        {/* Header */}
        <div className="border-b border-[var(--line)] px-5 py-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2 text-[12px] text-[var(--muted)]">
                <span className="font-mono font-medium text-[var(--text-soft)]">
                  {task.projectKey}
                </span>
                <span aria-hidden="true">·</span>
                <PulseStatusLabel status={task.status} />
                <span aria-hidden="true">·</span>
                <span className="font-mono">Run {task.run}</span>
              </div>
              <h2
                id="pulse-task-drawer-title"
                className="mt-1 font-mono text-[19px] font-bold tracking-tight text-[var(--text)]"
              >
                {task.jiraKey} · Run {task.run}
              </h2>
              <p className="mt-0.5 font-mono text-[12px] text-[var(--accent-text)] break-all">
                {task.link}
              </p>
            </div>
            <button
              ref={closeBtnRef}
              type="button"
              onClick={onClose}
              aria-label="Close task preview"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--bg)] text-[var(--muted)] transition hover:text-[var(--text)]"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>

          {/* Drawer Sub-Tabs */}
          <div
            role="tablist"
            aria-label="Task inspector sections"
            className="mt-4 flex items-center gap-1 border-b border-[var(--line)] -mb-4 pb-0"
          >
            {tabs.map((tab) => {
              const isSelected = currentTab === tab;
              return (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  onClick={() => setActiveTab(tab)}
                  className={`border-b-2 px-3 py-2 text-[12.5px] font-medium transition duration-150 whitespace-nowrap ${
                    isSelected
                      ? 'border-[var(--accent)] text-[var(--accent-text)] font-semibold'
                      : 'border-transparent text-[var(--muted)] hover:text-[var(--text)]'
                  }`}
                >
                  {TAB_LABELS[tab]}
                </button>
              );
            })}
          </div>
        </div>

        {/* Body (only renders active sub-tab content) */}
        <div className="flex-1 overflow-y-auto px-5 py-6 text-[13px]">
          {currentTab === 'overview' ? (
            <div className="stage-enter space-y-5">
              <dl className="grid grid-cols-2 gap-x-6 gap-y-4">
                <div>
                  <dt className="text-[11.5px] text-[var(--muted)]">Jira key</dt>
                  <dd className="mt-1 font-mono text-[14px] font-semibold text-[var(--text)]">
                    {task.jiraKey}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11.5px] text-[var(--muted)]">Project</dt>
                  <dd className="mt-1 font-mono text-[14px] font-semibold text-[var(--text)]">
                    {task.projectKey}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11.5px] text-[var(--muted)]">Status</dt>
                  <dd className="mt-1">
                    <PulseStatusLabel status={task.status} />
                  </dd>
                </div>
                <div>
                  <dt className="text-[11.5px] text-[var(--muted)]">Current step</dt>
                  <dd className="mt-1 font-mono text-[13.5px] font-medium text-[var(--accent-text)]">
                    {task.currentStep}
                  </dd>
                </div>
              </dl>

              <p className="border-t border-[var(--line)] pt-4 text-[12.5px] leading-relaxed text-[var(--muted)]">
                Local route preview for the PC Erwin Task detail screen. Target route:{' '}
                <span className="font-mono text-[var(--accent-text)]">{task.link}</span>.
              </p>
            </div>
          ) : null}

          {currentTab === 'decision' && task.decision ? (
            <div className="stage-enter space-y-4">
              <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
                <PulseGateLabel
                  gateKind={task.decision.gateKind}
                  label={task.decision.gateLabel}
                />
                <span className="text-[var(--line-strong)]" aria-hidden="true">·</span>
                <span
                  className={`font-semibold ${
                    task.decision.isOverdue
                      ? 'text-[var(--danger-text)]'
                      : 'text-[var(--warning-text)]'
                  }`}
                >
                  {task.decision.slaLabel}
                </span>
              </div>

              <h3 className="text-[16px] font-semibold text-[var(--text)]">
                {task.decision.title}
              </h3>
              <p className="leading-relaxed text-[var(--text-soft)]">
                {task.decision.reason}
              </p>

              <dl className="grid grid-cols-2 gap-4 border-t border-[var(--line)] pt-4 font-mono-num text-[12px]">
                <div>
                  <dt className="font-sans text-[11.5px] text-[var(--muted)]">Requested at</dt>
                  <dd className="mt-1 text-[var(--text)]">{task.decision.requestedAt}</dd>
                </div>
                <div>
                  <dt className="font-sans text-[11.5px] text-[var(--muted)]">Elapsed</dt>
                  <dd
                    className={`mt-1 font-semibold ${
                      task.decision.isOverdue
                        ? 'text-[var(--danger-text)]'
                        : 'text-[var(--text)]'
                    }`}
                  >
                    {task.decision.elapsedLabel}
                    {task.decision.elapsedHoursDetail
                      ? ` (${task.decision.elapsedHoursDetail})`
                      : ''}
                  </dd>
                </div>
                <div>
                  <dt className="font-sans text-[11.5px] text-[var(--muted)]">Current step</dt>
                  <dd className="mt-1 text-[var(--accent-text)]">{task.decision.currentStep}</dd>
                </div>
              </dl>
            </div>
          ) : null}

          {currentTab === 'incident' && task.stall ? (
            <div className="stage-enter space-y-4">
              <div className="text-[12.5px] font-semibold text-[var(--danger-text)]">
                {task.stall.stallReasonLabel}
              </div>

              <p className="leading-relaxed text-[var(--text)]">{task.stall.detail}</p>

              <dl className="grid grid-cols-2 gap-4 border-t border-[var(--line)] pt-4 font-mono-num text-[12px]">
                <div>
                  <dt className="font-sans text-[11.5px] text-[var(--muted)]">Incident ID</dt>
                  <dd className="mt-1 text-[var(--text)]">{task.stall.incidentId}</dd>
                </div>
                <div>
                  <dt className="font-sans text-[11.5px] text-[var(--muted)]">Workflow ID</dt>
                  <dd className="mt-1 text-[var(--text)]">{task.stall.workflowId}</dd>
                </div>
                <div>
                  <dt className="font-sans text-[11.5px] text-[var(--muted)]">Step handler</dt>
                  <dd className="mt-1 text-[var(--text)]">
                    {task.stall.stepName} ({task.stall.stepHandler})
                  </dd>
                </div>
                <div>
                  <dt className="font-sans text-[11.5px] text-[var(--muted)]">Heartbeat / Elapsed</dt>
                  <dd className="mt-1 font-semibold text-[var(--danger-text)]">
                    {task.stall.heartbeatAgeLabel} / {task.stall.elapsedLabel}
                  </dd>
                </div>
                <div>
                  <dt className="font-sans text-[11.5px] text-[var(--muted)]">Alerts</dt>
                  <dd className="mt-1 text-[var(--text)]">{task.stall.alertsCount}</dd>
                </div>
                <div>
                  <dt className="font-sans text-[11.5px] text-[var(--muted)]">First detected</dt>
                  <dd className="mt-1 text-[var(--text)]">{task.stall.firstDetectedAt}</dd>
                </div>
              </dl>
            </div>
          ) : null}

          {currentTab === 'delivery' && task.delivery ? (
            <div className="stage-enter space-y-4">
              <div className="flex items-center gap-2 text-[12.5px]">
                <span className="text-[var(--muted)]">Outcome</span>
                <PulseOutcomeText outcome={task.delivery.outcome} />
              </div>

              <dl className="grid grid-cols-2 gap-4 border-t border-[var(--line)] pt-4 font-mono-num text-[12px]">
                <div className="col-span-2">
                  <dt className="font-sans text-[11.5px] text-[var(--muted)]">Pull request</dt>
                  <dd className="mt-1 font-semibold text-[var(--pr-text)]">
                    {task.delivery.prNumber
                      ? `#${task.delivery.prNumber} (${task.delivery.prTitle})`
                      : '—'}
                  </dd>
                </div>
                <div>
                  <dt className="font-sans text-[11.5px] text-[var(--muted)]">First-pass CI</dt>
                  <dd className="mt-1 text-[var(--text)]">
                    {task.delivery.firstPassCiLabel}
                    {task.delivery.ciRuns !== null
                      ? ` (${task.delivery.ciRuns} run${task.delivery.ciRuns === 1 ? '' : 's'}, ${task.delivery.ciFailures} fail)`
                      : ''}
                  </dd>
                </div>
                <div>
                  <dt className="font-sans text-[11.5px] text-[var(--muted)]">Escalations</dt>
                  <dd
                    className={`mt-1 font-semibold ${
                      task.delivery.escalations > 0
                        ? 'text-[var(--warning-text)]'
                        : 'text-[var(--text)]'
                    }`}
                  >
                    {task.delivery.escalations}
                  </dd>
                </div>
                <div className="col-span-2">
                  <dt className="font-sans text-[11.5px] text-[var(--muted)]">Last updated</dt>
                  <dd className="mt-1 text-[var(--text)]">{task.delivery.updatedAt}</dd>
                </div>
              </dl>
            </div>
          ) : null}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 border-t border-[var(--line)] px-5 py-3.5">
          <button
            type="button"
            onClick={onClose}
            className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] border border-[var(--line-strong)] bg-[var(--bg)] px-3.5 py-2 text-[12px] font-medium text-[var(--text-soft)] transition hover:text-[var(--text)]"
          >
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Back to Project health</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded-[var(--radius-md)] bg-[var(--accent-fill)] px-4 py-2 text-[12px] font-semibold text-white transition hover:opacity-90"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
