import React, { useEffect, useRef, useState } from 'react';
import { KeyRound, ShieldAlert, X } from 'lucide-react';
import type { BillingKind, ProviderSlug, SubscriptionAccount } from '../../types/agents';
import { formatTimingNotice } from '../../utils/agentsLogic';

interface ConnectDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  onAddAccount: (newAcc: SubscriptionAccount) => void;
}

export function ConnectSubscriptionDrawer({
  isOpen,
  onClose,
  onAddAccount,
}: ConnectDrawerProps) {
  const [provider, setProvider] = useState<ProviderSlug>('claude-code');
  const [alias, setAlias] = useState('');
  const [configHome, setConfigHome] = useState('/home/supervisor/.claude');
  const [adapterCmd, setAdapterCmd] = useState('claude-agent-acp');
  const [workspace, setWorkspace] = useState('/tmp/pc-erwin-workspace');
  const [billing, setBilling] = useState<BillingKind>('subscription');

  const [termsConfirmed, setTermsConfirmed] = useState(false);
  const [termsRef, setTermsRef] = useState('');
  const [paidApiOptIn, setPaidApiOptIn] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const firstInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const prevFocus = document.activeElement as HTMLElement | null;
    firstInputRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      prevFocus?.focus();
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const trimmedAlias = alias.trim();
    if (!trimmedAlias) {
      setFormError('Account alias is required.');
      return;
    }

    if (!configHome.startsWith('/')) {
      setFormError('Isolated configHome must start with absolute root path "/".');
      return;
    }

    if (billing === 'subscription') {
      if (!termsConfirmed) {
        setFormError('You must confirm provider subscription automation terms.');
        return;
      }
      if (!termsRef.trim()) {
        setFormError('Automation terms reference text is required.');
        return;
      }
    } else {
      if (!paidApiOptIn) {
        setFormError('You must explicitly opt in to paid API billing allowlist enforcement.');
        return;
      }
    }

    const models = provider === 'claude-code' ? ['Opus', 'Sonnet', 'Haiku'] : ['gpt-5.1-codex'];

    const newAccount: SubscriptionAccount = {
      id: `acc-${Date.now()}`,
      alias: trimmedAlias,
      provider,
      billing,
      state: 'available',
      auth: 'verified',
      acp: 'v1',
      modelCount: models.length,
      models,
      quotaDetail: 'ACP v1 does not expose remaining 5-hour or weekly quota.',
      validatedAt: '2026-12-16 12:00:00 UTC',
      pinnedRun: 'None (new connection)',
      termsConfirmedAt: billing === 'subscription' ? '2026-12-16 12:00:00 UTC' : undefined,
      termsRef: billing === 'subscription' ? termsRef.trim() : undefined,
    };

    onAddAccount(newAccount);
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="connect-drawer-title"
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-full max-w-xl flex-col border-l border-[var(--line)] bg-[var(--panel)] shadow-2xl overflow-y-auto"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--line)] px-6 py-4">
          <div>
            <h2 id="connect-drawer-title" className="text-[17px] font-bold text-[var(--text)]">
              Connect subscription account
            </h2>
            <p className="text-[12px] text-[var(--muted)]">
              Register an authorized ACP provider subscription or paid API endpoint.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close drawer"
            className="flex h-9 w-9 items-center justify-center rounded-[var(--radius-md)] border border-[var(--line)] text-[var(--muted)] hover:text-[var(--text)]"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit} className="flex-1 p-6 space-y-5 text-[13px]">
          {formError ? (
            <div className="rounded-[var(--radius-md)] border border-[var(--danger-line)] bg-[var(--danger-surface)] p-3 text-[12.5px] text-[var(--danger-text)]">
              {formError}
            </div>
          ) : null}

          <div className="space-y-1.5">
            <label htmlFor="conn-provider" className="block font-medium text-[var(--text)]">
              Provider agent
            </label>
            <select
              id="conn-provider"
              value={provider}
              onChange={(e) => setProvider(e.target.value as ProviderSlug)}
              className="w-full rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--bg)] px-3 py-2 text-[13px] text-[var(--text)] focus:border-[var(--accent)]"
            >
              <option value="claude-code">claude-code (Anthropic ACP v1)</option>
              <option value="codex">codex (OpenAI Codex ACP v1)</option>
            </select>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="conn-alias" className="block font-medium text-[var(--text)]">
              Account alias / Email
            </label>
            <input
              ref={firstInputRef}
              id="conn-alias"
              type="text"
              value={alias}
              onChange={(e) => setAlias(e.target.value)}
              placeholder="e.g. supervisor-claude@example.test"
              className="w-full rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--bg)] px-3 py-2 text-[13px] font-mono text-[var(--text)] focus:border-[var(--accent)]"
              required
            />
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor="conn-config-home" className="block font-medium text-[var(--text)]">
                Isolated configHome path
              </label>
              <input
                id="conn-config-home"
                type="text"
                value={configHome}
                onChange={(e) => setConfigHome(e.target.value)}
                className="w-full rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--bg)] px-3 py-2 text-[12px] font-mono text-[var(--text)] focus:border-[var(--accent)]"
                required
              />
              <p className="text-[11px] text-[var(--muted)]">Must start with absolute root "/".</p>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="conn-adapter-cmd" className="block font-medium text-[var(--text)]">
                Adapter command
              </label>
              <input
                id="conn-adapter-cmd"
                type="text"
                value={adapterCmd}
                onChange={(e) => setAdapterCmd(e.target.value)}
                className="w-full rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--bg)] px-3 py-2 text-[12px] font-mono text-[var(--text)]"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="conn-workspace" className="block font-medium text-[var(--text)]">
              Workspace sandbox root
            </label>
            <input
              id="conn-workspace"
              type="text"
              value={workspace}
              onChange={(e) => setWorkspace(e.target.value)}
              className="w-full rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--bg)] px-3 py-2 text-[12px] font-mono text-[var(--text)]"
            />
          </div>

          <div className="space-y-2 pt-2 border-t border-[var(--line)]">
            <span className="block font-medium text-[var(--text)]">Billing authorization</span>
            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => setBilling('subscription')}
                className={`rounded-[var(--radius-md)] border p-3 text-left transition ${
                  billing === 'subscription'
                    ? 'border-[var(--accent)] bg-[var(--accent-surface)] text-[var(--accent-text)] font-semibold'
                    : 'border-[var(--line)] bg-[var(--bg)] text-[var(--text-soft)]'
                }`}
              >
                <div className="text-[13px]">Personal subscription</div>
                <div className="text-[11px] font-normal text-[var(--muted)] mt-0.5">ACP authorized plan</div>
              </button>
              <button
                type="button"
                onClick={() => setBilling('paid-api')}
                className={`rounded-[var(--radius-md)] border p-3 text-left transition ${
                  billing === 'paid-api'
                    ? 'border-[var(--accent)] bg-[var(--accent-surface)] text-[var(--accent-text)] font-semibold'
                    : 'border-[var(--line)] bg-[var(--bg)] text-[var(--text-soft)]'
                }`}
              >
                <div className="text-[13px]">Paid API billing</div>
                <div className="text-[11px] font-normal text-[var(--muted)] mt-0.5">Explicit environment opt-in</div>
              </button>
            </div>
          </div>

          {billing === 'subscription' ? (
            <div className="space-y-3 rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--panel-subtle)] p-4">
              <label className="flex items-start gap-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={termsConfirmed}
                  onChange={(e) => setTermsConfirmed(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-[var(--line)] text-[var(--accent)] focus:ring-[var(--accent)]"
                />
                <span className="text-[12.5px] text-[var(--text)] leading-snug">
                  Confirm provider subscription automation terms &amp; agent usage compliance.
                </span>
              </label>

              <div className="space-y-1">
                <label htmlFor="conn-terms-ref" className="block text-[11.5px] font-medium text-[var(--muted)]">
                  Automation terms reference (e.g. reviewed doc / agreement)
                </label>
                <input
                  id="conn-terms-ref"
                  type="text"
                  value={termsRef}
                  onChange={(e) => setTermsRef(e.target.value)}
                  placeholder="Reviewed provider automation terms"
                  className="w-full rounded-[var(--radius-sm)] border border-[var(--line)] bg-[var(--bg)] px-2.5 py-1.5 text-[12px] text-[var(--text)]"
                />
              </div>
            </div>
          ) : (
            <div className="space-y-3 rounded-[var(--radius-md)] border border-[var(--warning-line)] bg-[var(--warning-surface)]/30 p-4">
              <label className="flex items-start gap-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={paidApiOptIn}
                  onChange={(e) => setPaidApiOptIn(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-[var(--warning-line)] text-[var(--warning-text)] focus:ring-[var(--warning-text)]"
                />
                <span className="text-[12.5px] text-[var(--text)] leading-snug">
                  Explicitly opt in to paid API billing (credentials come only from allowlisted process environment).
                </span>
              </label>
            </div>
          )}

          {/* Contextual timing notice */}
          <div className="rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--bg)] p-3 text-[11.5px] text-[var(--muted)] leading-relaxed">
            <span className="font-semibold text-[var(--text-soft)]">When changes take effect: </span>
            {formatTimingNotice('disconnect')}
          </div>

          <div className="flex items-center justify-end gap-3 pt-4 border-t border-[var(--line)]">
            <button
              type="button"
              onClick={onClose}
              className="rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--bg)] px-4 py-2 text-[12.5px] font-medium text-[var(--text-soft)] hover:text-[var(--text)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] bg-[var(--accent-fill)] px-4 py-2 text-[12.5px] font-semibold text-white hover:opacity-90"
            >
              <KeyRound className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Connect account</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
