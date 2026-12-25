import type { ReactNode } from 'react';
import type { DashboardGate } from '../../src/dashboard-ui-contract';

const iconPaths = {
  alert: 'M12 3 2 20h20L12 3Zm0 7v4m0 3v.01',
  back: 'M19 12H5m6-6-6 6 6 6',
  check: 'm5 12 5 5 9-10',
  chevron: 'm9 6 6 6-6 6',
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 4v5l3 2',
  cross: 'm6 6 12 12M18 6 6 18',
  document: 'M6 3h8l4 4v14H6V3Zm8 0v4h4M9 12h6m-6 4h6',
  external: 'M14 4h6v6m0-6-9 9M18 14v6H4V6h6',
  filter: 'M3 5h18l-7 8v6l-4-2v-4L3 5Z',
  pull: 'M6 9v12M6 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6Zm12 12a3 3 0 1 0 0 6 3 3 0 0 0 0-6Zm0 0V9a3 3 0 0 0-3-3h-3',
  retry: 'M20 11a8 8 0 1 0-2 6m2-12v6h-6',
  shield: 'M12 3 5 6v5c0 5 3 8 7 10 4-2 7-5 7-10V6l-7-3Zm-3 9 2 2 4-4',
} as const;

export function Icon({ name }: { name: keyof typeof iconPaths }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d={iconPaths[name]} />
    </svg>
  );
}

export function Shell({ children, queueHref }: { children: ReactNode; queueHref: string }) {
  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href={queueHref} aria-label="PC Erwin human queue">
          <span className="brand-mark">PE</span>
          <span>
            <strong>PC Erwin</strong>
            <small>Supervision dashboard</small>
          </span>
        </a>
        <nav className="main-nav" aria-label="Dashboard navigation">
          <a className="nav-link active" href={queueHref}>Human queue</a>
        </nav>
      </header>
      {children}
    </div>
  );
}

export function StateView({ kind, title, body, action }: { kind: 'loading' | 'empty' | 'error'; title: string; body: string; action?: ReactNode }) {
  return (
    <section className={`state-view ${kind}`} aria-live="polite">
      {kind === 'loading'
        ? <span className="spinner" aria-hidden="true" />
        : <span className="state-icon"><Icon name={kind === 'error' ? 'alert' : 'check'} /></span>}
      <h2>{title}</h2>
      <p>{body}</p>
      {action}
    </section>
  );
}

export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';

export function statusTone(status: string): Tone {
  if (['succeeded', 'verified', 'approved', 'Done'].includes(status)) return 'success';
  if (['failed', 'rejected', 'blocked', 'Failed', 'Blocked'].includes(status)) return 'danger';
  if (['Awaiting Human', 'Waiting'].includes(status)) return 'warning';
  if (['started', 'In Progress'].includes(status)) return 'accent';
  return 'neutral';
}

export function Badge({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

export function gateLabel(gate: DashboardGate): string {
  return gate === 'plan-approval' ? 'Plan approval' : 'PR approval';
}

export function GateBadge({ gate }: { gate: DashboardGate }) {
  return (
    <span className={`badge gate ${gate}`}>
      <Icon name={gate === 'plan-approval' ? 'document' : 'pull'} />
      {gateLabel(gate)}
    </span>
  );
}

export function EvidenceCard({ icon, title, meta, children }: { icon: keyof typeof iconPaths; title: string; meta?: ReactNode; children: ReactNode }) {
  return (
    <section className="card evidence-card">
      <header className="card-heading">
        <h2><Icon name={icon} />{title}</h2>
        {meta}
      </header>
      {children}
    </section>
  );
}
