import { ExternalLink, KeyRound, ShieldAlert, Trash2 } from 'lucide-react';
import type { SubscriptionAccount } from '../../types/agents';

interface SubscriptionsViewProps {
  accounts: SubscriptionAccount[];
  onOpenConnectDrawer: () => void;
  onTestAccount: (id: string) => void;
  onDisconnectAccount: (id: string) => void;
}

export function SubscriptionsView({
  accounts,
  onOpenConnectDrawer,
  onTestAccount,
  onDisconnectAccount,
}: SubscriptionsViewProps) {
  return (
    <div className="stage-enter space-y-6">
      {/* Header & Primary Action */}
      <div className="flex flex-col gap-4 border-b border-[var(--line)] pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-[22px] font-bold tracking-tight text-[var(--text)]">
            Subscription accounts
          </h2>
          <p className="mt-1 text-[13px] text-[var(--muted)]">
            Manage authorized ACP provider subscriptions, token endpoints, and isolated adapter configurations.
          </p>
        </div>

        <button
          type="button"
          onClick={onOpenConnectDrawer}
          className="inline-flex items-center gap-2 rounded-[var(--radius-md)] bg-[var(--accent-fill)] px-4 py-2.5 text-[13px] font-semibold text-white transition hover:opacity-90 whitespace-nowrap self-start sm:self-auto"
        >
          <KeyRound className="h-4 w-4" aria-hidden="true" />
          <span>+ Connect subscription</span>
        </button>
      </div>

      {/* Accounts Table */}
      <div className="overflow-hidden rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel)]">
        {accounts.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 px-6 py-14 text-center">
            <ShieldAlert className="h-8 w-8 text-[var(--warning-text)]" aria-hidden="true" />
            <h3 className="text-[15px] font-semibold text-[var(--text)]">No subscription accounts connected</h3>
            <p className="max-w-md text-[13px] text-[var(--muted)]">
              Subscription setup required before starting Runs — connect a Claude or Codex account to assign delivery roles.
            </p>
            <button
              type="button"
              onClick={onOpenConnectDrawer}
              className="mt-3 rounded-[var(--radius-md)] bg-[var(--accent-fill)] px-4 py-2 text-[12.5px] font-semibold text-white"
            >
              Connect first subscription
            </button>
          </div>
        ) : (
          <div className="table-scroll">
            <table className="w-full min-w-[920px] border-collapse text-left text-[12.5px]">
              <thead>
                <tr className="border-b border-[var(--line)] bg-[var(--panel-subtle, #131d33)] text-[11.5px] font-medium text-[var(--muted)]">
                  <th scope="col" className="px-4 py-3">Account alias &amp; Provider</th>
                  <th scope="col" className="px-3 py-3">Billing &amp; Auth</th>
                  <th scope="col" className="px-3 py-3">State</th>
                  <th scope="col" className="px-3 py-3">ACP Models</th>
                  <th scope="col" className="px-3 py-3">Quota detail</th>
                  <th scope="col" className="px-3 py-3">Validated</th>
                  <th scope="col" className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--line)]">
                {accounts.map((acc) => {
                  const isAvailable = acc.state === 'available';
                  return (
                    <tr
                      key={acc.id}
                      className={`transition duration-150 ${
                        !isAvailable ? 'bg-[var(--danger-surface)]/20 opacity-75' : 'hover:bg-[var(--panel-hover)]'
                      }`}
                    >
                      <td className="px-4 py-3.5 align-top">
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-bold text-[var(--text)]">
                            {acc.alias}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11.5px]">
                          <span className="rounded-[var(--radius-sm)] bg-[var(--accent-surface)] px-2 py-0.5 font-mono text-[var(--accent-text)]">
                            {acc.provider}
                          </span>
                          <span className="text-[var(--muted)]">·</span>
                          <span className="font-mono text-[var(--muted)]">{acc.acp}</span>
                        </div>
                      </td>

                      <td className="px-3 py-3.5 align-top whitespace-nowrap">
                        <div className="font-medium capitalize text-[var(--text-soft)]">
                          {acc.billing.replace('-', ' ')}
                        </div>
                        <div className="mt-0.5 font-mono text-[11px] text-[var(--success-text)]">
                          {acc.auth}
                        </div>
                      </td>

                      <td className="px-3 py-3.5 align-top whitespace-nowrap">
                        {isAvailable ? (
                          <span className="inline-flex items-center gap-1.5 font-medium text-[var(--success-text)]">
                            <span className="h-2 w-2 rounded-full bg-[var(--success-fill)]" aria-hidden="true" />
                            <span>available</span>
                          </span>
                        ) : (
                          <div>
                            <span className="inline-flex items-center gap-1.5 font-medium text-[var(--danger-text)]">
                              <span className="h-2 w-2 rounded-full bg-[var(--danger-fill)]" aria-hidden="true" />
                              <span>disconnected</span>
                            </span>
                            {acc.disconnectedBy ? (
                              <div className="mt-1 font-mono text-[10.5px] text-[var(--muted)]">
                                By {acc.disconnectedBy} · {acc.disconnectReason}
                              </div>
                            ) : null}
                          </div>
                        )}
                      </td>

                      <td className="px-3 py-3.5 align-top">
                        {acc.modelCount > 0 ? (
                          <div className="font-mono text-[11.5px] text-[var(--text-soft)]">
                            {acc.models.join(', ')}
                          </div>
                        ) : (
                          <span className="font-mono text-[var(--muted)]">0 models</span>
                        )}
                      </td>

                      <td className="px-3 py-3.5 align-top text-[11.5px] text-[var(--muted)] max-w-xs">
                        {acc.quotaDetail}
                      </td>

                      <td className="px-3 py-3.5 align-top font-mono-num text-[11px] text-[var(--muted)] whitespace-nowrap">
                        {acc.validatedAt}
                      </td>

                      <td className="px-4 py-3.5 text-right align-top whitespace-nowrap">
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            disabled={!isAvailable}
                            onClick={() => onTestAccount(acc.id)}
                            className="rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--bg)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-soft)] transition hover:border-[var(--accent)] hover:text-[var(--text)] disabled:opacity-40"
                          >
                            Test
                          </button>
                          <button
                            type="button"
                            disabled={!isAvailable}
                            onClick={() => onDisconnectAccount(acc.id)}
                            className="inline-flex items-center gap-1 rounded-[var(--radius-md)] border border-[var(--danger-line)] bg-[var(--danger-surface)]/50 px-2.5 py-1 text-[11.5px] font-medium text-[var(--danger-text)] transition hover:bg-[var(--danger-surface)] disabled:opacity-40"
                          >
                            <Trash2 className="h-3 w-3" aria-hidden="true" />
                            <span>Disconnect</span>
                          </button>
                        </div>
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
