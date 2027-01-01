import { useCallback,useEffect,useState,type FormEvent } from 'react';
import type { DashboardSubscriptionAccount,DashboardSubscriptionGrantMode,DashboardAgentProvider } from '../../src/dashboard-agents-contract';
import { changeSubscriptionGrant,connectSubscriptionAccount,disconnectSubscriptionAccount,listSubscriptionAccounts,signInSubscriptionAccount,subscriptionUsage,testSubscriptionAccount,type SubscriptionUsage } from './agents-api';
import { useVerifiedActor } from './operator-session';
import { Badge } from './components';

function GrantControls({account,disabled,onSave}:{account:DashboardSubscriptionAccount;disabled:boolean;onSave:(mode:DashboardSubscriptionGrantMode,keys:string[],revision:string)=>void}) {
  const [mode,setMode]=useState<DashboardSubscriptionGrantMode>(account.projectAccess?.mode??'selected-projects');
  const [keys,setKeys]=useState(account.projectAccess?.projectKeys.join(', ')??'');
  return <form onSubmit={e=>{e.preventDefault();if(account.projectAccess)onSave(mode,mode==='selected-projects'?keys.split(',').map(k=>k.trim().toUpperCase()).filter(Boolean):[],account.projectAccess.revision);}}>
    <label>Project access <select value={mode} onChange={e=>setMode(e.target.value as DashboardSubscriptionGrantMode)} disabled={disabled}>
      <option value="selected-projects">Selected projects</option><option value="all-my-projects">All my projects</option><option value="no-project-access">No project access</option>
    </select></label>
    {mode==='selected-projects'&&<label>Project keys (comma separated)<input value={keys} onChange={e=>setKeys(e.target.value)} disabled={disabled} placeholder="No projects" /></label>}
    <button className="secondary-button" disabled={disabled||!account.projectAccess}>Save explicit grant</button>
  </form>;
}
export function PersonalSubscriptionsPage(){
  const actor=useVerifiedActor();const [accounts,setAccounts]=useState<DashboardSubscriptionAccount[]>([]);const [loading,setLoading]=useState(true);const [busy,setBusy]=useState(false);const [error,setError]=useState('');const [notice,setNotice]=useState('');const [usage,setUsage]=useState<Record<string,SubscriptionUsage>>({});
  const [provider,setProvider]=useState<DashboardAgentProvider>('claude-code');const [alias,setAlias]=useState('');const [configHome,setConfigHome]=useState('');const [terms,setTerms]=useState('');const [confirmed,setConfirmed]=useState(false);const [billing,setBilling]=useState<'subscription'|'paid-api'>('subscription');
  const load=useCallback(async()=>{setLoading(true);setError('');try{setAccounts(await listSubscriptionAccounts(true));}catch(e){setAccounts([]);setError(e instanceof Error?e.message:'Unable to load accounts');}finally{setLoading(false);}},[]);
  useEffect(()=>{if(actor)void load();},[actor,load]);
  async function act(fn:()=>Promise<unknown>,message:string){setBusy(true);setError('');setNotice('');try{await fn();setNotice(message);await load();}catch(e){setError(e instanceof Error?e.message:'Operation denied');}finally{setBusy(false);}}
  async function connect(e:FormEvent){e.preventDefault();if(!actor||!confirmed)return;await act(()=>connectSubscriptionAccount({provider,accountAlias:alias.trim(),configHome:configHome.trim(),actor,billing:billing==='subscription'?{choice:'subscription',subscriptionAutomation:{confirmed,confirmedAt:new Date().toISOString(),reference:terms.trim()}}:{choice:'paid-api',paidApiOptIn:confirmed,paidApiOptInAt:new Date().toISOString()}}),'Account connected with no Project access.');}
  return <main className="page settings-page"><header className="page-heading"><h1>User Profile</h1><p>Personal subscription ownership and unattended Project consent. Your provider manages sign-in; no credentials are displayed.</p></header>
    {!actor?<p role="alert">A verified human session is required.</p>:<>
      <h2>My subscription accounts</h2><p>New accounts default to Selected projects (empty). Grants never change provider, billing, or budget and quota rules.</p>
      <button className="secondary-button" disabled={busy||loading} onClick={()=>void load()}>Refresh</button>{error&&<p role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}{loading&&<p role="status">Loading personal accounts…</p>}
      {!loading&&!accounts.length&&<p>No personal subscription accounts.</p>}
      {accounts.map(account=><section className="card" key={account.accountId}><h3>{account.accountAlias} <Badge tone={account.connectionState==='available'?'success':'warning'}>{account.connectionState}</Badge></h3><p>{account.provider} · {account.billing.choice}</p>
        <GrantControls key={account.projectAccess?.revision} account={account} disabled={busy||loading||account.connectionState==='disconnected'} onSave={(mode,keys,revision)=>void act(()=>changeSubscriptionGrant(account.accountId,mode,keys,revision),'Project grant saved.')}/>
        <div className="inline-actions"><button className="secondary-button" disabled={busy||loading||account.connectionState==='disconnected'} onClick={()=>void act(()=>testSubscriptionAccount(account.accountId),'Account tested.')}>Test</button>
        <button className="secondary-button" disabled={busy||loading||account.connectionState==='disconnected'} onClick={()=>void act(()=>signInSubscriptionAccount(account.accountId,{actor}),'Provider sign-in completed.')}>Provider sign-in</button>
        <button className="secondary-button" disabled={busy||loading||account.connectionState==='disconnected'} onClick={()=>void act(()=>disconnectSubscriptionAccount(account.accountId,{actor}),'Disconnected; Project access revoked.')}>Disconnect</button>
        <button className="secondary-button" disabled={busy||loading} onClick={()=>void act(async()=>{const latest=await subscriptionUsage(account.accountId);setUsage(prev=>({...prev,[account.accountId]:latest}));},'Consumption loaded.')}>Show consumption</button></div>
        {usage[account.accountId]&&<dl><dt>Recorded calls (unfinished)</dt><dd>{usage[account.accountId].recordedCalls} ({usage[account.accountId].unfinishedCalls})</dd><dt>Reported input / output tokens</dt><dd>{usage[account.accountId].reportedInputTokens} / {usage[account.accountId].reportedOutputTokens}</dd><dt>Calls missing usage evidence</dt><dd>{usage[account.accountId].callsMissingUsage}</dd><dt>Recorded cost (millionths of USD, includes estimates)</dt><dd>{usage[account.accountId].recordedCostMicros}</dd></dl>}
      </section>)}
      <section className="card"><h2>Connect personal subscription</h2><form onSubmit={e=>void connect(e)}><label>Provider <select value={provider} onChange={e=>setProvider(e.target.value as DashboardAgentProvider)} disabled={busy}><option value="claude-code">Claude Code</option><option value="codex">Codex</option></select></label>
      <label>Account alias<input required value={alias} onChange={e=>setAlias(e.target.value)} disabled={busy}/></label><label>Unique isolated configuration directory<input required value={configHome} onChange={e=>setConfigHome(e.target.value)} disabled={busy}/></label>
      <label>Billing choice<select value={billing} onChange={e=>{setBilling(e.target.value as 'subscription'|'paid-api');setConfirmed(false);}} disabled={busy}><option value="subscription">Personal subscription</option><option value="paid-api">Paid API (explicit opt-in)</option></select></label>
      <label><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)} disabled={busy}/> {billing==='subscription'?'I verified the provider subscription automation terms':'I explicitly opt into this paid API connection; individual Task consent is still required.'}</label>{billing==='subscription'&&<label>Terms reference<input required value={terms} onChange={e=>setTerms(e.target.value)} disabled={busy}/></label>}<button className="primary-button" disabled={busy||!confirmed}>Connect subscription</button></form></section>
    </>}
  </main>;
}
