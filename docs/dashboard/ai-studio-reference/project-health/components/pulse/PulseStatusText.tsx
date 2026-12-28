import type { CanonicalTaskStatus, DeliveryOutcomeLabel, GateKind } from '../../types/health';

export function statusColorClass(status: CanonicalTaskStatus): string {
  switch (status) {
    case 'In Progress':
      return 'text-[var(--accent-text)]';
    case 'Awaiting Human':
    case 'Waiting':
      return 'text-[var(--warning-text)]';
    case 'Blocked':
    case 'Failed':
      return 'text-[var(--danger-text)]';
    case 'Done':
      return 'text-[var(--success-text)]';
    case 'Ready':
    case 'Cancelled':
    default:
      return 'text-[var(--muted)]';
  }
}

export function statusSwatchClass(status: CanonicalTaskStatus): string {
  switch (status) {
    case 'In Progress':
      return 'bg-[var(--accent)]';
    case 'Awaiting Human':
      return 'bg-[var(--warning-fill)]';
    case 'Waiting':
      return 'bg-[var(--warning-text)]';
    case 'Blocked':
      return 'bg-[var(--danger-fill)]';
    case 'Failed':
      return 'bg-[var(--danger-text)]';
    case 'Done':
      return 'bg-[var(--success-fill)]';
    case 'Ready':
      return 'bg-[var(--muted)]';
    case 'Cancelled':
    default:
      return 'bg-[var(--line-strong)]';
  }
}

export function PulseStatusLabel({ status }: { status: CanonicalTaskStatus }) {
  return (
    <span className={`inline-flex items-center gap-1.5 text-[12px] font-medium whitespace-nowrap ${statusColorClass(status)}`}>
      <span
        className={`h-1.5 w-1.5 rounded-[2px] shrink-0 ${statusSwatchClass(status)}`}
        aria-hidden="true"
      />
      <span>{status}</span>
    </span>
  );
}

export function PulseGateLabel({ gateKind, label }: { gateKind: GateKind; label: string }) {
  return (
    <span
      className={`text-[12px] font-medium whitespace-nowrap ${
        gateKind === 'pr-approval' ? 'text-[var(--pr-text)]' : 'text-[var(--warning-text)]'
      }`}
    >
      {label}
    </span>
  );
}

export function PulseOutcomeText({ outcome }: { outcome: DeliveryOutcomeLabel }) {
  const tone =
    outcome === 'Merged'
      ? 'text-[var(--success-text)]'
      : outcome === 'Failed'
        ? 'text-[var(--danger-text)]'
        : 'text-[var(--accent-text)]';
  return <span className={`text-[12px] font-medium whitespace-nowrap ${tone}`}>{outcome}</span>;
}
