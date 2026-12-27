import { RefreshCw } from 'lucide-react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Info,
  XCircle,
} from 'lucide-react';

export type NoticeTone = 'success' | 'warning' | 'danger' | 'accent';

interface NoticeBannerProps {
  tone: NoticeTone;
  title: string;
  body: string;
  action?: React.ReactNode;
  className?: string;
}

const STYLES: Record<NoticeTone, { wrap: string; title: string; icon: React.ReactNode }> = {
  success: {
    wrap: 'border-[var(--success-line)] bg-[var(--success-surface)] text-[var(--success-text)]',
    title: 'text-[var(--success-text)]',
    icon: <CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--success-text)]" />,
  },
  warning: {
    wrap: 'border-[var(--warning-line)] bg-[var(--warning-surface)] text-[var(--warning-text)]',
    title: 'text-[var(--warning-text)]',
    icon: <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--warning-text)]" />,
  },
  danger: {
    wrap: 'border-[var(--danger-line)] bg-[var(--danger-surface)] text-[var(--danger-text)]',
    title: 'text-[var(--danger-text)]',
    icon: <XCircle className="h-4 w-4 shrink-0 text-[var(--danger-text)]" />,
  },
  accent: {
    wrap: 'border-[var(--accent-line)] bg-[var(--accent-surface)] text-[var(--accent-text)]',
    title: 'text-[var(--accent-text)]',
    icon: <Info className="h-4 w-4 shrink-0 text-[var(--accent-text)]" />,
  },
};

export function NoticeBanner({ tone, title, body, action, className = '' }: NoticeBannerProps) {
  const style = STYLES[tone];
  return (
    <div
      role="status"
      aria-live={tone === 'danger' ? 'assertive' : 'polite'}
      className={`flex flex-col gap-2 rounded-[var(--radius-md)] border px-4 py-3 text-[12.5px] sm:flex-row sm:items-center sm:justify-between ${style.wrap} ${className}`}
    >
      <div className="flex min-w-0 items-start gap-3">
        <span className="mt-0.5">{style.icon}</span>
        <div className="min-w-0 space-y-0.5">
          <p className={`font-semibold leading-snug ${style.title}`}>{title}</p>
          <p className="leading-relaxed text-[var(--text-soft)] break-words">{body}</p>
        </div>
      </div>
      {action ? <div className="shrink-0 sm:ml-4">{action}</div> : null}
    </div>
  );
}

export function StateViewAgents({
  variant,
  title,
  body,
  onRetry,
}: {
  variant: 'loading' | 'empty' | 'error';
  title: string;
  body: string;
  onRetry?: () => void;
}) {
  return (
    <div
      role={variant === 'error' ? 'alert' : 'status'}
      className="flex min-h-[320px] flex-col items-center justify-center rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel)] px-6 py-12 text-center"
    >
      <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-full border border-[var(--line)] bg-[var(--bg)] text-[var(--muted)]">
        <Clock className="h-6 w-6 animate-pulse" aria-hidden="true" />
      </div>
      <h2 className="text-[16px] font-semibold text-[var(--text)]">{title}</h2>
      <p className="mt-1.5 max-w-md text-[13px] leading-relaxed text-[var(--muted)]">{body}</p>
      {variant === 'error' && onRetry ? (
        <button
          type="button"
          onClick={onRetry}
          className="mt-5 inline-flex items-center gap-2 rounded-[var(--radius-md)] bg-[var(--accent-fill)] px-4 py-2 text-[12.5px] font-semibold text-white transition hover:opacity-90"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          Retry
        </button>
      ) : null}
    </div>
  );
}
