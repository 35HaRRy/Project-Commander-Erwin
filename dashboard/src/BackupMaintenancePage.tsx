import { useCallback, useEffect, useState } from 'react';
import { getCsrfToken } from './auth-api';
import { useVerifiedSession } from './operator-session';

interface Backup {
  backup_id: string; status: string; started_at: string; completed_at: string | null;
  format: string | null; local_status: string; offsite_status: string;
}
interface Rehearsal { rehearsal_id: string; backup_id: string | null; status: string; completed_at: string | null }
interface Alert { notification_id: string; state: string; created_at: string }
interface Reports { backups: Backup[]; rehearsals: Rehearsal[]; notifications: Alert[]; protectionNotice: string; recoveryNotice: string }

export function BackupMaintenancePage() {
  const session = useVerifiedSession();
  const permitted = session?.user.globalRole === 'admin' || session?.user.globalRole === 'owner';
  const [data,setData] = useState<Reports | null>(null);
  const [error,setError] = useState('');
  const [notice,setNotice] = useState('');
  const [busy,setBusy] = useState(false);
  const refresh = useCallback(async () => {
    setError('');
    try {
      const response = await fetch('/api/dashboard/maintenance',{ credentials: 'same-origin' });
      if (!response.ok) throw new Error('Unable to read maintenance reports.');
      setData(await response.json() as Reports);
    } catch { setData(null); setError('Unable to read maintenance reports.'); }
  },[]);
  useEffect(() => { if (permitted) void refresh(); },[permitted,refresh]);
  async function start(kind: 'backups' | 'rehearsals', backupId?: string) {
    setBusy(true); setNotice(''); setError('');
    try {
      const csrf = await getCsrfToken();
      const response = await fetch('/api/dashboard/maintenance/'+kind,{
        method:'POST', credentials:'same-origin',
        headers:{'content-type':'application/json', ...(csrf ? {'x-csrf-token':csrf} : {})},
        body:JSON.stringify(backupId ? {backupId} : {}),
      });
      if (!response.ok) throw new Error('Maintenance request rejected. Fresh Admin authentication may be required.');
      setNotice('Maintenance workflow started. Refresh reports to check its result.');
      await refresh();
    } catch (e) { setError(e instanceof Error ? e.message : 'Maintenance request failed.'); }
    finally { setBusy(false); }
  }
  if (!permitted) return <main className="page"><h1>Backup assurance</h1><p>Global Admin access is required.</p></main>;
  return <main className="page">
    <header className="page-heading"><h1>Backup assurance</h1><p>Backup history and isolated integrity rehearsals.</p>
      <div className="card-actions">
        <button type="button" className="secondary-button" onClick={()=>void refresh()}>Refresh</button>
        <button type="button" className="primary-button" disabled={busy || !data} onClick={()=>void start('backups')}>Start encrypted backup</button>
      </div>
    </header>
    {error && <p role="alert" className="notice notice-error">{error}</p>}
    {notice && <p role="status" className="notice">{notice}</p>}
    {!data && !error && <p>Loading maintenance reports…</p>}
    {data && <>
      <p className="notice">{data.protectionNotice}</p><p>{data.recoveryNotice}</p>
      <section className="card"><h2>Recent backups</h2>
        {data.backups.length===0 && <p>No backup recorded.</p>}
        <ul>{data.backups.map(backup=><li key={backup.backup_id}>
          <strong>{backup.status}</strong> · {backup.started_at} · {backup.format ?? 'Legacy'} · Local: {backup.local_status} · Off-site: {backup.offsite_status}
          {backup.status==='succeeded' && <button type="button" className="secondary-button" disabled={busy} onClick={()=>void start('rehearsals',backup.backup_id)}>Verify integrity / rehearse</button>}
        </li>)}</ul>
      </section>
      <section className="card"><h2>Restore rehearsals</h2><ul>{data.rehearsals.map(item=><li key={item.rehearsal_id}>{item.status} · {item.completed_at ?? 'Pending'} · {item.backup_id ?? 'Backup selection pending'}</li>)}</ul></section>
      <section className="card"><h2>Backup alerts</h2><ul>{data.notifications.map(item=><li key={item.notification_id}>{item.state} · {item.created_at} · {item.notification_id}</li>)}</ul></section>
    </>}
  </main>;
}
