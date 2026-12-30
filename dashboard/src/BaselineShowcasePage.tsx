import { useState, type FormEvent } from 'react';
import {
  dashboardThemeTokens,
  TASK_STATUSES,
} from '../../src/dashboard-baseline';
import {
  fixtureNow,
  fixtureQueueItems,
  formatElapsed,
  validateDecisionInput,
  type DashboardAction,
  type DashboardQueueItem,
} from '../../src/dashboard-ui-contract';
import type { DecisionOutcome } from './api';
import {
  ApprovalDialog,
  Badge,
  DataTable,
  EvidenceCard,
  formatDisplayTime,
  GateBadge,
  StatusLabel,
  type DataTableColumn,
} from './components';

const baselineTableColumns: readonly DataTableColumn<DashboardQueueItem>[] = [
  { key: 'jiraKey', header: 'Task', mono: true, render: (row) => `${row.jiraKey} · Run ${row.run}` },
  { key: 'project', header: 'Project', mono: true, render: (row) => <Badge>{row.projectKey}</Badge> },
  { key: 'gate', header: 'Gate', render: (row) => <GateBadge gate={row.gate} /> },
  { key: 'status', header: 'Status', render: () => <StatusLabel status="Awaiting Human" /> },
  { key: 'wait', header: 'Elapsed wait', align: 'right', render: (row) => <span className="elapsed">{formatElapsed(row.waitingMs)}</span> },
];

export function BaselineShowcasePage() {
  const [modalOpen, setModalOpen] = useState(false);
  const [actor, setActor] = useState('supervisor@example.test');
  const [action, setAction] = useState<DashboardAction>('approve');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<DecisionOutcome | null>(null);

  const handleModalSubmit = (event: FormEvent) => {
    event.preventDefault();
    const validation = validateDecisionInput({ action, reason });
    if (validation) {
      setError(validation);
      return;
    }
    setError(null);
    setResult({
      status: 'accepted',
      current: {
        actor: actor || 'supervisor@example.test',
        action,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
        decidedAt: fixtureNow,
      },
    });
  };

  const resetModal = () => {
    setAction('approve');
    setReason('');
    setError(null);
    setResult(null);
  };

  const colorEntries = Object.entries(dashboardThemeTokens.color).slice(0, 12);

  return (
    <main className="page baseline-grid">
      <header className="page-heading">
        <h1>
          Dashboard design baseline
          <span className="count">Classic Dashboard</span>
        </h1>
        <p>Shared theme tokens and reusable React components captured at {formatDisplayTime(fixtureNow)}.</p>
      </header>

      <EvidenceCard icon="document" title="Theme tokens (color, type, spacing, radii)">
        <div className="token-grid">
          {colorEntries.map(([key, token]) => (
            <div className="token-swatch" key={key}>
              <span className="token-chip" style={{ background: token.value }} aria-hidden="true" />
              <div className="token-meta">
                <code>{token.cssVar}</code>
                <span>{token.value}</span>
              </div>
            </div>
          ))}
        </div>
        <div className="inset">
          <p className="split">
            <span>Type scale: <strong>{dashboardThemeTokens.type.xs.value} / {dashboardThemeTokens.type.sm.value} / {dashboardThemeTokens.type.md.value} / {dashboardThemeTokens.type.lg.value}</strong></span>
            <span>Spacing: <strong>{dashboardThemeTokens.spacing.space1.value}–{dashboardThemeTokens.spacing.space4.value}</strong></span>
            <span>Radii: <strong>{dashboardThemeTokens.radii.sm.value} / {dashboardThemeTokens.radii.md.value} / {dashboardThemeTokens.radii.lg.value}</strong></span>
          </p>
        </div>
      </EvidenceCard>

      <EvidenceCard icon="shield" title="Status labels and gate badges">
        <div className="badge-row">
          {TASK_STATUSES.map((status) => <StatusLabel key={status} status={status} />)}
        </div>
        <div className="badge-row">
          <GateBadge gate="plan-approval" />
          <GateBadge gate="pr-approval" />
        </div>
      </EvidenceCard>

      <EvidenceCard icon="filter" title="Reusable data table">
        <DataTable
          ariaLabel="Baseline pending decisions table"
          caption="Pending decisions"
          columns={baselineTableColumns}
          rows={fixtureQueueItems}
          rowKey={(row) => `${row.jiraKey}/${row.run}`}
          highlightRow={(row) => row.jiraKey === 'BETA-42'}
        />
        <DataTable
          ariaLabel="Empty data table example"
          columns={baselineTableColumns}
          rows={[]}
          rowKey={(row) => row.jiraKey}
          emptyTitle="No matching rows"
          emptyBody="Filter criteria matched zero synthetic records."
        />
      </EvidenceCard>

      <EvidenceCard
        icon="shield"
        title="Reusable approval dialog"
        meta={
          <button
            type="button"
            className="primary-button"
            onClick={() => {
              resetModal();
              setModalOpen(true);
            }}
          >
            Open approval dialog
          </button>
        }
      >
        <p>Approval controls render either inline in Task detail or as an accessible modal dialog for secondary screens.</p>
      </EvidenceCard>

      <ApprovalDialog
        variant="dialog"
        open={modalOpen}
        subjectLabel="PR approval"
        description={fixtureQueueItems[0].reason}
        actor={actor}
        onActorChange={setActor}
        action={action}
        onActionChange={(next) => { setAction(next); setError(null); }}
        reason={reason}
        onReasonChange={setReason}
        error={error}
        result={result}
        onSubmit={handleModalSubmit}
        onClose={() => setModalOpen(false)}
      />
    </main>
  );
}
