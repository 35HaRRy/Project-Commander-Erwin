import { useEffect, useState } from 'react';
import { Badge, StateView, formatDisplayTime } from './components';
import { useVerifiedSession } from './operator-session';
import { TestLabLifecyclePanel } from './TestLabLifecyclePanel';
import type { TestLabDashboard, TestLabEnvironmentView, TestLabResult } from '../../src/test-lab-dashboard-contract';

const resultLabels:Record<TestLabResult,string>={passed:'Passed (historical)',blocked:'Blocked',failed:'Failed'};
const statusLabels:Record<string,string>={available:'Available',unavailable:'Unavailable',unverified:'Unverified',stale:'Stale',unregistered:'Unregistered'};
const gib=(bytes:number|null)=>bytes===null?'Unknown':`${(bytes/1024**3).toFixed(1)} GiB`;
function currentAvailability(env:TestLabEnvironmentView,serverNow:number,threshold:number){
  return serverNow-Date.parse(env.observedAt)>threshold?'stale':env.availability;
}
export function TestLabPage(){
  const session=useVerifiedSession();
  const [project,setProject]=useState('');
  const [recoveryProject,setRecoveryProject]=useState('');
  const [status,setStatus]=useState<TestLabResult|''>('');
  const [profile,setProfile]=useState('');
  const [reload,setReload]=useState(0);
  // Key the entire snapshot by verified identity and filter. Never retain it on
  // a failed request, including revoked sessions or changed authorization.
  const key=JSON.stringify([session?.sessionId,session?.user.userId,session?.user.globalRole,session?.user.projectRoles,project,status,profile,reload]);
  const [state,setState]=useState<{key:string;data:TestLabDashboard|null;error:boolean;loadedAt:number}>({key:'',data:null,error:false,loadedAt:0});
  const [tick,setTick]=useState(0);
  useEffect(()=>{
    let cancelled=false;
    const controller=new AbortController();
    if(!session){return ()=>controller.abort();}
    const params=new URLSearchParams();
    if(project)params.set('project',project);
    if(status)params.set('status',status);
    if(profile)params.set('profile',profile);
    void fetch('/api/dashboard/test-lab'+(params.size?'?'+params.toString():''),{credentials:'same-origin',cache:'no-store',signal:controller.signal})
      .then(async response=>{
        if(!response.ok)throw Error('unavailable');
        const data=await response.json() as TestLabDashboard;
        if(!cancelled)setState({key,data,error:false,loadedAt:performance.now()});
      })
      .catch(()=>{if(!cancelled)setState({key,data:null,error:true,loadedAt:0});});
    return ()=>{cancelled=true;controller.abort();};
    // The key binds all request-relevant session/filter values.
  },[key,profile,project,session,status]);
  useEffect(()=>{const timer=window.setInterval(()=>setTick(value=>value+1),1000);return ()=>window.clearInterval(timer);},[]);
  const visible=state.key===key?state:null;
  const data=visible?.data;
  // Lifecycle recovery has its own scoped authorization and durable records.
  // Never reuse stale evidence for operations that require fresh eligibility.
  const knownProjects=session?Object.keys(session.user.projectRoles):[];
  const projectOptions=[...new Set(session?.user.globalRole?[...knownProjects,...(data?.projects??[]),...(project?[project]:[])]:knownProjects)].sort();
  const lifecycleProject=projectOptions.includes(project)?project:'';
  // Advance freshness using elapsed monotonic time, not an untrusted local clock.
  const serverNow=data?Date.parse(data.generatedAt)+Math.max(0,performance.now()-(visible?.loadedAt??0)):0;
  void tick;
  return <main className="page test-lab-page">
    <div className="page-heading"><h1>Integration Test Lab <Badge>Offline</Badge></h1>
      <p className="muted">Operator-staged evidence and scoped offline requests. No connected runner or external service controls.</p>
    </div>
    <div className="test-lab-toolbar"><button type="button" className="secondary-button" onClick={()=>setReload(v=>v+1)}>Refresh</button>
      {data&&<span className="muted">Last read {formatDisplayTime(data.generatedAt)}</span>}</div>
    {session&&<div className="test-lab-filters">
        <label htmlFor="test-lab-project">Project<select id="test-lab-project" value={project} onChange={e=>setProject(e.target.value)}>
          <option value="">All authorized projects</option>{projectOptions.map(p=><option key={p}>{p}</option>)}
        </select></label>
        {session.user.globalRole&&!data&&<form onSubmit={e=>{e.preventDefault();if(/^[A-Z][A-Z0-9_]{0,39}$/.test(recoveryProject))setProject(recoveryProject);}}>
          <label>Recovery Project key<input value={recoveryProject} onChange={e=>setRecoveryProject(e.target.value)} maxLength={40}/></label>
          <button type="submit" className="secondary-button" disabled={!/^[A-Z][A-Z0-9_]{0,39}$/.test(recoveryProject)}>View scoped requests</button>
        </form>}
        <label htmlFor="test-lab-status">Run result<select id="test-lab-status" value={status} onChange={e=>setStatus(e.target.value as TestLabResult|'')}>
          <option value="">All results</option><option value="passed">Passed</option><option value="blocked">Blocked</option><option value="failed">Failed</option>
        </select></label>
        <label htmlFor="test-lab-profile">Profile<select id="test-lab-profile" value={profile} onChange={e=>setProfile(e.target.value)}>
          <option value="">All profiles</option><option value="backup-alert-readiness-v1">Backup alert readiness v1</option>
        </select></label>
      </div>}
    {session&&<TestLabLifecyclePanel key={lifecycleProject+'/'+session.sessionId} project={lifecycleProject} refresh={reload} environments={data?data.environments.map(e=>({...e,availability:currentAvailability(e,serverNow,data.staleThresholdMs)})):[]}/>}
    {!session?<StateView kind="error" title="Test Lab data unavailable" body="A verified operator session is required."/>:
      visible?.error?<StateView kind="error" title="Test Lab data unavailable" body="The current snapshot or permission could not be verified. Refresh after resolving the issue."/>:
      !data?<StateView kind="loading" title="Loading Test Lab" body="Reading authorized evidence."/>:
      <>
      <section className="test-lab-section" aria-label="Environments"><h2>Environments</h2>
        {!data.environments.length?<StateView kind="empty" title="No registered environments" body="An operator must stage verified environment metadata first."/>:
          <div className="test-lab-grid">{data.environments.map(env=>{
            const availability=currentAvailability(env,serverNow,data.staleThresholdMs);
            return <article className="test-lab-card" key={env.projectKey+'/'+env.environmentId}>
              <div className="test-lab-card-heading"><h3>{env.environmentId}</h3><Badge tone={availability==='available'?'success':'warning'}>{statusLabels[availability]}</Badge></div>
              <dl><dt>Project</dt><dd>{env.projectKey}</dd><dt>Runtime</dt><dd>{env.runtime==='rootless-verified'?'Rootless verified':'Unverified'}</dd>
                <dt>Available RAM</dt><dd>{gib(env.freeMemoryBytes)}</dd><dt>Available disk</dt><dd>{gib(env.freeDiskBytes)}</dd><dt>Last check</dt><dd>{formatDisplayTime(env.observedAt)}</dd></dl>
              {availability==='stale'&&<p className="muted">Observation expired; current availability is unknown.</p>}
            </article>;
          })}</div>}
      </section>
      <section className="test-lab-section" aria-label="Profiles"><h2>Profiles</h2>
        {!data.profiles.length?<p className="muted">No profiles registered for this Project.</p>:<div className="test-lab-grid">{data.profiles.map(p=><article key={p.profile} className="test-lab-card">
          <div className="test-lab-card-heading"><h3>{p.profile}</h3><Badge>Offline</Badge></div>
          <dl><dt>Version</dt><dd>{p.version}</dd><dt>Projects</dt><dd>{p.projects.join(', ')}</dd><dt>Minimum RAM</dt><dd>{gib(p.minimumMemoryBytes)}</dd><dt>Minimum disk</dt><dd>{gib(p.minimumDiskBytes)}</dd><dt>Readiness timeout</dt><dd>{p.readyTimeoutSeconds}s</dd></dl>
          <p className="muted">Preloaded exact images, reviewed source and dedicated rootless environment required. No external delivery.</p></article>)}</div>}
      </section>
      <section className="test-lab-section" aria-label="Run history"><h2>Run history</h2><p className="muted">Completed historical records only. Missing final evidence is never a pass.</p>
        {!data.runs.length?<StateView kind="empty" title="No matching run evidence" body="No final evidence matches the selected filters."/>:
          <div className="test-lab-grid">{data.runs.map(r=>{
            const env=data.environments.find(e=>e.projectKey===r.projectKey&&e.environmentId===r.environmentId);
            const envStatus=env?currentAvailability(env,serverNow,data.staleThresholdMs):'unregistered';
            return <article key={[r.projectKey,r.environmentId,r.runId].join('/')} className="test-lab-card">
              <div className="test-lab-card-heading"><h3>{r.runId}</h3><Badge tone={r.result==='passed'?'success':r.result==='failed'?'danger':'warning'}>{resultLabels[r.result]}</Badge></div>
              <dl><dt>Project</dt><dd>{r.projectKey}</dd><dt>Environment</dt><dd>{r.environmentId} ({statusLabels[envStatus]})</dd><dt>Profile</dt><dd>{r.profile}</dd>
                <dt>Issue / PR</dt><dd>#{r.issue} / #{r.pr}</dd><dt>Source revision</dt><dd className="mono">{r.commit}</dd>
                <dt>Recorded at</dt><dd>{formatDisplayTime(r.recordedAt)}</dd><dt>Duration</dt><dd>{(r.elapsedMs/1000).toFixed(1)}s</dd>
                <dt>Reason</dt><dd>{r.reason}</dd><dt>Cleanup</dt><dd>{r.cleanup}</dd><dt>Model</dt><dd>Unknown</dd>
                <dt>External delivery</dt><dd>Not tested</dd></dl>
              <a href={r.evidenceHref} target="_blank" rel="noopener noreferrer">View scoped evidence</a>
            </article>;
          })}</div>}
      </section>
    </>}
  </main>;
}
