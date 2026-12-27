import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  GitPullRequest,
  RotateCcw,
  Send,
  Sliders,
} from 'lucide-react';
import type {
  ProjectPolicy,
  RoleAssignment,
  RoutingPrRecord,
  SubscriptionAccount,
} from '../../types/agents';
import { MODEL_CATALOG } from '../../data/agentsData';
import { formatTimingNotice, validateRoleAssignments } from '../../utils/agentsLogic';

interface RolesViewProps {
  assignments: Record<string, RoleAssignment>;
  onUpdateAssignment: (roleName: string, updated: RoleAssignment) => void;
  onRestoreInheritance: (roleName: string) => void;
  onRestoreAll: () => void;
  accounts: SubscriptionAccount[];
  policy: ProjectPolicy;
  onUpdatePolicy: (nextPolicy: ProjectPolicy) => void;
  onSubmitRoutingPr: (newPr: RoutingPrRecord) => void;
  projectKey: string;
}

export function RolesView({
  assignments,
  onUpdateAssignment,
  onRestoreInheritance,
  onRestoreAll,
  accounts,
  policy,
  onUpdatePolicy,
  onSubmitRoutingPr,
  projectKey,
}: RolesViewProps) {
  const [prUrl, setPrUrl] = useState(`https://github.com/35HaRRy/Project-Commander-Erwin/pull/105`);
  const [prTitle, setPrTitle] = useState(`Update delivery role assignments for ${projectKey}`);
  const [prSummary, setPrSummary] = useState('Adjust model and account assignments with independent reviewer check.');
  const [successNotice, setSuccessNotice] = useState<string | null>(null);

  const availableAccounts = accounts.filter((a) => a.state === 'available');
  const validation = validateRoleAssignments(assignments, accounts, policy);

  const hasAnyOverrides = Object.values(assignments).some((a) => a.source === 'project');

  const handleSubmitPr = (e: React.FormEvent) => {
    e.preventDefault();
    if (!validation.isValid) return;

    const prNumberMatch = prUrl.match(/\/pull\/(\d+)/);
    const prNumber = prNumberMatch ? parseInt(prNumberMatch[1], 10) : 105;

    const summaryParts = Object.entries(assignments)
      .map(([role, a]) => `${role}: ${a.agent}/${a.model}`)
      .join(' · ');

    const newPr: RoutingPrRecord = {
      id: `pr-${prNumber}`,
      scope: `project: ${projectKey}`,
      status: 'pending-approval',
      summaryText: summaryParts,
      prNumber,
      prUrl: prUrl.trim(),
      prTitle: prTitle.trim(),
      takesEffectText: 'Takes effect for new Runs after human PR approval and activation',
      createdAt: '2026-12-16 12:00:00 UTC',
    };

    onSubmitRoutingPr(newPr);
    setSuccessNotice(`Routing PR #${prNumber} submitted successfully and recorded in pending queue.`);
  };

  return (
    <div className="stage-enter space-y-8">
      {/* Header */}
      <div className="flex flex-col gap-4 border-b border-[var(--line)] pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-[22px] font-bold tracking-tight text-[var(--text)]">
            Effective role assignments ({projectKey})
          </h2>
          <p className="mt-1 text-[13px] text-[var(--muted)]">
            Configure Planner, Implementer, and Reviewer bindings. Changes require a human-approved routing PR.
          </p>
        </div>

        <div className="flex items-center gap-3">
          {hasAnyOverrides ? (
            <button
              type="button"
              onClick={onRestoreAll}
              className="inline-flex items-center gap-1.5 rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--panel)] px-3 py-2 text-[12.5px] font-medium text-[var(--text-soft)] hover:text-[var(--text)] whitespace-nowrap"
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Restore all inherited</span>
            </button>
          ) : null}
        </div>
      </div>

      {successNotice ? (
        <div className="rounded-[var(--radius-md)] border border-[var(--success-line)] bg-[var(--success-surface)] p-4 text-[13px] text-[var(--success-text)] flex items-center justify-between">
          <span>{successNotice}</span>
          <button type="button" onClick={() => setSuccessNotice(null)} className="text-[var(--success-text)] font-bold">
            &times;
          </button>
        </div>
      ) : null}

      {/* Validation & Independence Banner */}
      {!validation.isValid ? (
        <div role="alert" className="rounded-[var(--radius-lg)] border border-[var(--danger-line)] bg-[var(--danger-surface)] p-4 text-[13px] text-[var(--danger-text)] space-y-1">
          <div className="flex items-center gap-2 font-semibold">
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Routing PR blocked: {validation.errorCode}</span>
          </div>
          <p className="text-[12.5px] leading-relaxed text-[var(--text-soft)]">
            {validation.message}
          </p>
        </div>
      ) : (
        <div className="rounded-[var(--radius-lg)] border border-[var(--success-line)] bg-[var(--success-surface)]/60 p-4 text-[13px] text-[var(--success-text)] flex items-center gap-2">
          <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span className="font-semibold">All role assignments and Reviewer provider independence checks validated successfully.</span>
        </div>
      )}

      {/* Role Assignments Matrix */}
      <div className="space-y-4">
        <h3 className="text-[16px] font-semibold text-[var(--text)]">Role bindings &amp; overrides</h3>

        <div className="grid grid-cols-1 gap-5 lg:grid-cols-3">
          {(['Planner', 'Implementer', 'Reviewer'] as const).map((roleName) => {
            const assignment = assignments[roleName];
            const isOverridden = assignment.source === 'project';

            const filteredModels = MODEL_CATALOG.filter((m) => m.agent === assignment.agent);

            return (
              <div
                key={roleName}
                className={`flex flex-col justify-between rounded-[var(--radius-lg)] border bg-[var(--panel)] p-5 transition ${
                  isOverridden ? 'border-[var(--accent-line)]' : 'border-[var(--line)]'
                }`}
              >
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-[15px] font-bold text-[var(--text)]">
                      {roleName}
                    </span>
                    <span
                      className={`rounded-[var(--radius-sm)] px-2 py-0.5 font-mono text-[11px] font-semibold ${
                        isOverridden
                          ? 'bg-[var(--accent-surface)] text-[var(--accent-text)]'
                          : 'bg-[var(--bg)] text-[var(--muted)]'
                      }`}
                    >
                      {assignment.source} {isOverridden ? `(${assignment.version})` : ''}
                    </span>
                  </div>

                  <div className="space-y-3 text-[12.5px]">
                    <div className="space-y-1">
                      <label htmlFor={`role-agent-${roleName}`} className="block font-medium text-[var(--muted)]">
                        Agent
                      </label>
                      <select
                        id={`role-agent-${roleName}`}
                        value={assignment.agent}
                        onChange={(e) => {
                          const newAgent = e.target.value as any;
                          const defaultModel = MODEL_CATALOG.find((m) => m.agent === newAgent)?.id ?? 'Opus';
                          onUpdateAssignment(roleName, {
                            ...assignment,
                            agent: newAgent,
                            model: defaultModel,
                            source: 'project',
                            version: 'newover',
                          });
                        }}
                        className="w-full rounded-[var(--radius-sm)] border border-[var(--line)] bg-[var(--bg)] px-2.5 py-1.5 text-[12.5px] text-[var(--text)]"
                      >
                        <option value="claude-code">claude-code</option>
                        <option value="codex">codex</option>
                      </select>
                    </div>

                    <div className="space-y-1">
                      <label htmlFor={`role-model-${roleName}`} className="block font-medium text-[var(--muted)]">
                        Model
                      </label>
                      <select
                        id={`role-model-${roleName}`}
                        value={assignment.model}
                        onChange={(e) => {
                          onUpdateAssignment(roleName, {
                            ...assignment,
                            model: e.target.value,
                            source: 'project',
                            version: 'newover',
                          });
                        }}
                        className="w-full rounded-[var(--radius-sm)] border border-[var(--line)] bg-[var(--bg)] px-2.5 py-1.5 text-[12.5px] text-[var(--text)] font-mono"
                      >
                        {filteredModels.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.id} {m.free ? '(Free)' : ''}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="space-y-1">
                      <label htmlFor={`role-account-${roleName}`} className="block font-medium text-[var(--muted)]">
                        Account alias
                      </label>
                      <select
                        id={`role-account-${roleName}`}
                        value={assignment.accountAlias}
                        onChange={(e) => {
                          const acc = availableAccounts.find((a) => a.alias === e.target.value);
                          onUpdateAssignment(roleName, {
                            ...assignment,
                            accountAlias: e.target.value,
                            provider: acc ? acc.provider : assignment.provider,
                            source: 'project',
                            version: 'newover',
                          });
                        }}
                        className="w-full rounded-[var(--radius-sm)] border border-[var(--line)] bg-[var(--bg)] px-2.5 py-1.5 text-[12.5px] text-[var(--text)] font-mono truncate"
                      >
                        {availableAccounts.map((acc) => (
                          <option key={acc.id} value={acc.alias}>
                            {acc.alias} ({acc.provider})
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                </div>

                <div className="mt-5 pt-3 border-t border-[var(--line)] flex items-center justify-between">
                  <span className="font-mono text-[11px] text-[var(--muted)]">
                    Provider: {assignment.provider}
                  </span>
                  {isOverridden ? (
                    <button
                      type="button"
                      onClick={() => onRestoreInheritance(roleName)}
                      className="text-[11.5px] font-medium text-[var(--accent-text)] hover:underline"
                    >
                      Restore inheritance
                    </button>
                  ) : (
                    <span className="text-[11px] text-[var(--muted)]">Inherited default</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Project Policy Controls */}
      <div className="rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel)] p-6 space-y-4">
        <h3 className="text-[15px] font-semibold text-[var(--text)]">Project policy restrictions ({projectKey})</h3>

        <div className="space-y-3 text-[13px]">
          <label className="flex items-center gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={policy.confidentialBlocked}
              onChange={(e) => onUpdatePolicy({ ...policy, confidentialBlocked: e.target.checked })}
              className="h-4 w-4 rounded border-[var(--line)] text-[var(--accent)]"
            />
            <span className="text-[var(--text)]">Confidential project (blocks free models)</span>
          </label>

          <div className="space-y-1.5">
            <span className="block font-medium text-[var(--muted)] text-[12px]">Permitted providers</span>
            <div className="flex flex-wrap items-center gap-4">
              {(['anthropic', 'openai', 'opencode'] as const).map((prov) => {
                const checked = policy.permittedProviders.includes(prov);
                return (
                  <label key={prov} className="flex items-center gap-2 cursor-pointer text-[12.5px]">
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => {
                        const next = e.target.checked
                          ? [...policy.permittedProviders, prov]
                          : policy.permittedProviders.filter((p) => p !== prov);
                        if (next.length === 0) return; // Keep at least one
                        onUpdatePolicy({ ...policy, permittedProviders: next });
                      }}
                      className="h-4 w-4 rounded border-[var(--line)] text-[var(--accent)]"
                    />
                    <span className="font-mono">{prov}</span>
                  </label>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {/* Submit Routing PR Section */}
      <div className="rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--panel)] p-6 space-y-5">
        <div className="flex items-center gap-2 text-[16px] font-semibold text-[var(--text)]">
          <GitPullRequest className="h-5 w-5 text-[var(--pr-text)]" aria-hidden="true" />
          <span>Submit routing PR for role changes</span>
        </div>

        <form onSubmit={handleSubmitPr} className="space-y-4 text-[13px]">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor="pr-url-input" className="block font-medium text-[var(--text)]">
                GitHub Pull Request URL
              </label>
              <input
                id="pr-url-input"
                type="url"
                value={prUrl}
                onChange={(e) => setPrUrl(e.target.value)}
                placeholder="https://github.com/org/repo/pull/105"
                className="w-full rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--bg)] px-3 py-2 font-mono text-[12px] text-[var(--text)]"
                required
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="pr-title-input" className="block font-medium text-[var(--text)]">
                PR Title
              </label>
              <input
                id="pr-title-input"
                type="text"
                value={prTitle}
                onChange={(e) => setPrTitle(e.target.value)}
                className="w-full rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--bg)] px-3 py-2 text-[12.5px] text-[var(--text)]"
                required
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="pr-summary-input" className="block font-medium text-[var(--text)]">
              Change summary notes
            </label>
            <input
              id="pr-summary-input"
              type="text"
              value={prSummary}
              onChange={(e) => setPrSummary(e.target.value)}
              className="w-full rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--bg)] px-3 py-2 text-[12.5px] text-[var(--text)]"
            />
          </div>

          <div className="rounded-[var(--radius-md)] border border-[var(--line)] bg-[var(--bg)] p-3 text-[11.5px] text-[var(--muted)] leading-relaxed">
            <span className="font-semibold text-[var(--text-soft)]">When changes take effect: </span>
            {formatTimingNotice('routing-pr')}
          </div>

          <div className="flex justify-end pt-2">
            <button
              type="submit"
              disabled={!validation.isValid}
              className="inline-flex items-center gap-2 rounded-[var(--radius-md)] bg-[var(--accent-fill)] px-5 py-2.5 text-[13px] font-semibold text-white transition hover:opacity-90 disabled:opacity-40"
            >
              <Send className="h-4 w-4" aria-hidden="true" />
              <span>Submit routing PR</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
