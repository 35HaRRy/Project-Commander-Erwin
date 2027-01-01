import { useEffect, useState } from 'react';
import { budgetHoldActionOptions, type RunCheckpoint, type RecoveryCommandInput } from '../../src/run-recovery';
import { readBudgetHold, submitBudgetHold } from './budgets-api';
import { useVerifiedSession } from './operator-session';

export function BudgetHoldControls({jiraKey, run, projectKey, stale, refreshKey, onChange, expectedCheckpointId, expectedExecutionId}: {
  jiraKey: string; run: number; projectKey: string; stale: boolean; refreshKey: string; onChange: () => void;
  expectedCheckpointId?: string; expectedExecutionId?: string;
}) {
  const session = useVerifiedSession();
  const [checkpoint, setCheckpoint] = useState<RunCheckpoint | null>(null);
  const [custom, setCustom] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    setCheckpoint(null);
    if (stale) return;
    void readBudgetHold(jiraKey, run).then(value => { if (active) setCheckpoint(value); }).catch(() => {
      if (active) setCheckpoint(null);
    });
    return () => { active = false; };
  }, [jiraKey, run, stale, refreshKey, expectedCheckpointId, expectedExecutionId]);
  const hold = checkpoint?.budgetHold;
  if (!checkpoint || checkpoint.jiraKey !== jiraKey || checkpoint.run !== run
    || (expectedCheckpointId && checkpoint.checkpointId !== expectedCheckpointId)
    || (expectedExecutionId && checkpoint.executionId !== expectedExecutionId)) {
    return expectedCheckpointId ? <p role="status">Budget checkpoint unavailable or changed. Refresh before deciding.</p> : null;
  }
  const canOperate = [session?.user.globalRole, session?.user.projectRoles[projectKey]].some(role => ['operator', 'admin', 'owner'].includes(role ?? ''));
  const disabled = stale || busy || !canOperate;
  const options = hold ? budgetHoldActionOptions(hold) : null;
  const amount = /^[1-9][0-9]{0,15}$/.test(custom) ? Number(custom) : 0;
  async function submit(command: Pick<RecoveryCommandInput, 'command' | 'budgetAction' | 'extraBudgetMicros'>) {
    if (disabled || !checkpoint || !session) return;
    setBusy(true);
    setNotice('');
    try {
      const result = await submitBudgetHold(checkpoint, {...command, actor: session.user.email});
      setNotice(result.detail);
      if (command.budgetAction !== 'remind') setCheckpoint(null);
      onChange();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Budget hold action failed');
    } finally {
      setBusy(false);
    }
  }
  return <section aria-label="Budget hold actions">
    <h4>Budget hold actions</h4>
    {!hold && checkpoint.requiredBudgetIncreaseMicros !== null && <button type="button" disabled={disabled}
      onClick={() => void submit({command: 'continue', extraBudgetMicros: checkpoint.requiredBudgetIncreaseMicros!})}>
      Approve required increase (+{checkpoint.requiredBudgetIncreaseMicros} micro-USD)
    </button>}
    {hold && options && <>
    {options.increase25Micros !== null && <button type="button" disabled={disabled || options.increase25Micros === 0 || (hold.maxIncreaseMicros !== undefined && options.increase25Micros > hold.maxIncreaseMicros)} onClick={() => void submit({command: 'continue', budgetAction: 'increase-25'})}>
      Increase by 25% (+{options.increase25Micros} micro-USD)
    </button>}
    {hold.scope === 'task' && <div>
      <label>Custom amount (micro-USD) <input type="text" inputMode="numeric" value={custom} onChange={event => setCustom(event.target.value)} disabled={disabled}/></label>
      <button type="button" disabled={disabled || amount <= 0 || amount > (hold.maxIncreaseMicros ?? 1_000_000_000_000_000)} onClick={() => void submit({command: 'continue', budgetAction: 'custom', extraBudgetMicros: amount})}>Approve custom amount</button>
    </div>}
    <button type="button" disabled={disabled} onClick={() => void submit({command: 'continue', budgetAction: 'remind'})}>Remind in 15 mins</button>
    <button type="button" disabled={disabled || !options.resetEnabled} onClick={() => void submit({command: 'continue', budgetAction: 'wait-reset'})}>Wait for limit reset</button>
    <p>{options.resetEnabled ? `Next reset (estimated UTC): ${hold.resetAt}` : 'Fixed Task and step budgets do not reset.'}</p>
    </>}
    <button type="button" disabled={disabled} onClick={() => void submit({command: 'restart-from-plan'})}>Replan within remaining budget</button>
    <button type="button" disabled={disabled} onClick={() => { if (window.confirm('Cancel this Task?')) void submit({command: 'cancel'}); }}>Cancel Task</button>
    {notice && <p role="status">{notice}</p>}
  </section>;
}
