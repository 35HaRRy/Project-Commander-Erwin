import { useEffect, useId, useRef, type FormEvent, type ReactNode } from 'react';
import {
  decisionOutcomeMessage,
  type DashboardAction,
  type DashboardGate,
} from '../../src/dashboard-ui-contract';
import type { DecisionOutcome } from './api';
import { useVerifiedSession } from './operator-session';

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
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm7.4-1.5a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z',
  shield: 'M12 3 5 6v5c0 5 3 8 7 10 4-2 7-5 7-10V6l-7-3Zm-3 9 2 2 4-4',
} as const;

export type IconName = keyof typeof iconPaths;

export function Icon({ name }: { name: IconName }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
      <path d={iconPaths[name]} />
    </svg>
  );
}

export function formatDisplayTime(value: string): string {
  return value.replace('T', ' ').replace('.000Z', ' UTC').replace('Z', ' UTC');
}

export interface NavItem {
  id: string;
  label: string;
  href: string;
  active?: boolean;
  badge?: string | number;
}

export function Navigation({ items, ariaLabel = 'Dashboard navigation' }: { items: readonly NavItem[]; ariaLabel?: string }) {
  return (
    <nav className="main-nav" aria-label={ariaLabel}>
      {items.map((item) => (
        <a
          key={item.id}
          className={`nav-link${item.active ? ' active' : ''}`}
          href={item.href}
          aria-current={item.active ? 'page' : undefined}
        >
          <span>{item.label}</span>
          {item.badge !== undefined && <span className="nav-badge">{item.badge}</span>}
        </a>
      ))}
    </nav>
  );
}

export function Shell({
  children,
  queueHref,
  navItems,
  subtitle = 'Supervision dashboard',
}: {
  children: ReactNode;
  queueHref: string;
  navItems?: readonly NavItem[];
  subtitle?: string;
}) {
  const session = useVerifiedSession();
  const resolvedNav = navItems ?? [{ id: 'queue', label: 'Human queue', href: queueHref, active: true }];
  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="brand" href={queueHref} aria-label="PC Erwin human queue">
          <span className="brand-mark">PE</span>
          <span>
            <strong>PC Erwin</strong>
            <small>{subtitle}</small>
          </span>
        </a>
        <Navigation items={resolvedNav} />
        {session && <a className="verified-identity" href="/dashboard/settings/sessions" title={session.user.email} aria-label={`Verified operator ${session.user.email}`}><span>Verified operator</span><strong>{session.user.email}</strong></a>}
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
  if (['succeeded', 'verified', 'approved', 'Done', 'available', 'valid', 'active'].includes(status)) return 'success';
  if (['failed', 'rejected', 'blocked', 'Failed', 'Blocked', 'unavailable', 'invalid'].includes(status)) return 'danger';
  if (['Awaiting Human', 'Waiting', 'pending-approval'].includes(status)) return 'warning';
  if (['started', 'In Progress'].includes(status)) return 'accent';
  return 'neutral';
}

export function Badge({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

export function StatusLabel({ status, tone, icon }: { status: string; tone?: Tone; icon?: IconName }) {
  const resolvedTone = tone ?? statusTone(status);
  return (
    <span className={`badge ${resolvedTone}`} data-status-label={status} data-tone={resolvedTone}>
      {icon && <Icon name={icon} />}
      {status}
    </span>
  );
}

export function gateLabel(gate: DashboardGate): string {
  if (gate === 'plan-approval') return 'Plan approval';
  if (gate === 'task-budget') return 'Task budget approval';
  if (gate === 'clarity-gate') return 'Missing information';
  if (gate === 'dependency-approval') return 'Dependency approval';
  if (gate === 'review-discussion') return 'Needs Discussion';
  if (gate === 'provider-fallback') return 'Provider fallback';
  if (gate === 'tool-permission') return 'Tool permission';
  if (gate === 'rollback-approval') return 'Rollback approval';
  return 'PR approval';
}

export function GateBadge({ gate }: { gate: DashboardGate }) {
  const icon: IconName = gate === 'plan-approval' ? 'document' : gate === 'task-budget' ? 'shield' : 'pull';
  return (
    <span className={`badge gate ${gate}`}>
      <Icon name={icon} />
      {gateLabel(gate)}
    </span>
  );
}

export function EvidenceCard({ icon, title, meta, children }: { icon: IconName; title: string; meta?: ReactNode; children: ReactNode }) {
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

export interface DataTableColumn<T> {
  key: string;
  header: string;
  render: (row: T) => ReactNode;
  align?: 'left' | 'right';
  mono?: boolean;
}

export interface DataTableProps<T> {
  columns: readonly DataTableColumn<T>[];
  rows: readonly T[];
  rowKey: (row: T) => string;
  caption?: string;
  ariaLabel?: string;
  emptyTitle?: string;
  emptyBody?: string;
  loading?: boolean;
  highlightRow?: (row: T) => boolean;
}

export function DataTable<T>({
  columns,
  rows,
  rowKey,
  caption,
  ariaLabel,
  emptyTitle = 'No rows available',
  emptyBody = 'There are no records matching the current view.',
  loading = false,
  highlightRow,
}: DataTableProps<T>) {
  if (loading) {
    return (
      <div className="table-wrap">
        <div className="table-empty" aria-live="polite">
          <span className="spinner" aria-hidden="true" />
          <strong>Loading rows…</strong>
        </div>
      </div>
    );
  }

  return (
    <div className="table-wrap">
      <table className="data-table" aria-label={ariaLabel}>
        {caption && <caption className="visually-hidden">{caption}</caption>}
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column.key} scope="col" className={column.align === 'right' ? 'align-right' : undefined}>
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr className="empty-row">
              <td colSpan={columns.length}>
                <div className="table-empty">
                  <strong>{emptyTitle}</strong>
                  <p>{emptyBody}</p>
                </div>
              </td>
            </tr>
          ) : (
            rows.map((row) => (
              <tr key={rowKey(row)} className={highlightRow?.(row) ? 'is-highlighted' : undefined}>
                {columns.map((column) => {
                  const classes = [
                    column.align === 'right' ? 'align-right' : '',
                    column.mono ? 'mono' : '',
                  ].filter(Boolean).join(' ') || undefined;
                  return (
                    <td key={column.key} className={classes}>
                      {column.render(row)}
                    </td>
                  );
                })}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}

export function OutcomeNotice({ result }: { result: DecisionOutcome }) {
  return (
    <div className={`outcome ${result.status}`} role="status">
      <Icon name={result.status === 'accepted' ? 'check' : 'alert'} />
      <div>
        <strong>{decisionOutcomeMessage(result)}</strong>
        {result.current && (
          <p>
            {result.current.action} by {result.current.actor} at {formatDisplayTime(result.current.decidedAt)}
            {result.current.reason ? ` — ${result.current.reason}` : ''}
          </p>
        )}
      </div>
    </div>
  );
}

export interface ApprovalDialogProps {
  variant?: 'panel' | 'dialog';
  open?: boolean;
  titlePrefix?: string;
  subjectLabel: string;
  description: string;
  actor: string;
  onActorChange: (value: string) => void;
  actorPlaceholder?: string;
  verifiedActor?: boolean;
  action: DashboardAction;
  onActionChange: (value: DashboardAction) => void;
  actions?: readonly DashboardAction[];
  reason: string;
  onReasonChange: (value: string) => void;
  maxReasonLength?: number;
  reviewDiscussion?: boolean;
  error?: string | null;
  submitting?: boolean;
  disabled?: boolean;
  result?: DecisionOutcome | null;
  onSubmit: (event: FormEvent) => void;
  onReload?: () => void;
  onClose?: () => void;
  secondaryAction?: ReactNode;
  titleId?: string;
}

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
    (element) => element.offsetParent !== null || element === document.activeElement,
  );
}

export function ApprovalDialog({
  variant = 'panel',
  open = true,
  titlePrefix = 'Decision required:',
  subjectLabel,
  description,
  actor,
  onActorChange,
  actorPlaceholder = 'Supervisor used to start the Run',
  verifiedActor = false,
  action,
  onActionChange,
  actions = ['approve', 'reject'],
  reason,
  onReasonChange,
  maxReasonLength = 500,
  reviewDiscussion = false,
  error = null,
  submitting = false,
  disabled = false,
  result = null,
  onSubmit,
  onReload,
  onClose,
  secondaryAction,
  titleId,
}: ApprovalDialogProps) {
  const generatedId = useId();
  const resolvedTitleId = titleId ?? `approval-title-${generatedId}`;
  const reasonId = `rejection-reason-${generatedId}`;
  const hintId = `rejection-reason-hint-${generatedId}`;
  const dialogRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (variant !== 'dialog' || !open) return;
    const dialog = dialogRef.current;
    if (!dialog) return;

    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const initialFocusables = getFocusableElements(dialog);
    (initialFocusables[0] ?? dialog).focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (onCloseRef.current) {
          event.preventDefault();
          onCloseRef.current();
        }
        return;
      }
      if (event.key !== 'Tab') return;

      const focusables = getFocusableElements(dialog);
      if (focusables.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !dialog.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !dialog.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (previousFocus && previousFocus.isConnected) previousFocus.focus();
    };
  }, [variant, open]);

  if (variant === 'dialog' && !open) return null;

  const answeredElsewhere = result?.status === 'duplicate' || result?.status === 'stale';
  const controlsDisabled = disabled || submitting || answeredElsewhere || result?.status === 'accepted';

  const content = (
    <section
      ref={dialogRef}
      className={`card decision-panel${variant === 'dialog' ? ' approval-dialog' : ''}`}
      aria-labelledby={resolvedTitleId}
      role={variant === 'dialog' ? 'dialog' : undefined}
      aria-modal={variant === 'dialog' ? true : undefined}
      tabIndex={variant === 'dialog' ? -1 : undefined}
    >
      <div className={variant === 'dialog' ? 'split dialog-header' : undefined}>
        <h2 id={resolvedTitleId}>
          <Icon name="shield" />
          {titlePrefix} <span className="accent">{subjectLabel}</span>
        </h2>
        {variant === 'dialog' && onClose && (
          <button type="button" className="secondary-button dialog-close" onClick={onClose} aria-label="Close approval dialog">
            <Icon name="cross" />Close
          </button>
        )}
      </div>
      <p>{description}</p>
      {result && <OutcomeNotice result={result} />}
      <form onSubmit={onSubmit} className="decision-form">
        <label className="field">
          {verifiedActor ? 'Verified operator' : 'Supervisor actor'}
          <input
            name="actor"
            readOnly={verifiedActor}
            value={actor}
            onChange={(event) => onActorChange(event.target.value)}
            placeholder={actorPlaceholder}
            disabled={controlsDisabled}
            required
          />
        </label>
        <fieldset disabled={controlsDisabled}>
          <legend>Decision action</legend>
          <div className="action-choice">
            {actions.map(choice => {
              const label = choice === 'approve' ? 'Approve' : choice === 'reject' ? 'Reject'
                : choice === 'grill' ? reviewDiscussion ? 'Clarify and correct' : 'Grill (answer questions)' : 'Start as is';
              const negative = choice === 'reject';
              return (
                <label key={choice} className={negative ? 'reject' : 'approve'}>
                  <input
                    type="radio"
                    name={`action-${generatedId}`}
                    value={choice}
                    checked={action === choice}
                    onChange={() => onActionChange(choice)}
                    disabled={controlsDisabled}
                  />
                  <Icon name={negative ? 'cross' : 'check'} />{label}
                </label>
              );
            })}
          </div>
        </fieldset>
        {(action === 'reject' || action === 'grill') && (
          <div className="field">
            <label htmlFor={reasonId}>{action === 'grill' ? reviewDiscussion ? 'Review clarification' : 'Readiness answers' : 'Rejection reason'}</label>
            <textarea
              id={reasonId}
              value={reason}
              onChange={(event) => onReasonChange(event.target.value)}
              rows={3}
              maxLength={action === 'grill' ? 2000 : maxReasonLength}
              placeholder={action === 'grill' ? reviewDiscussion ? 'Clarify the reviewer’s question; a new correction and review are required' : 'Answer the missing-information questions' : 'Explain what must be corrected'}
              disabled={controlsDisabled}
              aria-required="true"
              aria-describedby={hintId}
            />
            <p id={hintId} className="split">
              <span>{action === 'grill' ? reviewDiscussion ? 'Required for review clarification' : 'Required for readiness answers' : 'Required for rejections'}</span>
              <span>{reason.length}/{action === 'grill' ? 2000 : maxReasonLength}</span>
            </p>
          </div>
        )}
        {error && <p className="form-error" role="alert"><Icon name="alert" />{error}</p>}
        <div className="card-actions">
          {secondaryAction}
          {answeredElsewhere && onReload && (
            <button type="button" className="secondary-button" onClick={onReload}>Load current state</button>
          )}
          <button type="submit" className={`primary-button ${action}`} disabled={controlsDisabled}>
            {submitting ? 'Submitting…' : action === 'approve' ? 'Submit approval' : action === 'reject' ? 'Submit rejection'
              : action === 'grill' ? reviewDiscussion ? 'Submit clarification' : 'Submit answers' : 'Confirm start as is'}
          </button>
        </div>
      </form>
    </section>
  );

  if (variant === 'dialog') {
    return (
      <div
        className="dialog-backdrop"
        onClick={(event) => {
          if (event.target === event.currentTarget && onClose) onClose();
        }}
      >
        {content}
      </div>
    );
  }

  return content;
}
