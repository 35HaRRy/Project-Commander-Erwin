import { useEffect,useState } from 'react';
import { Badge,StateView } from './components';
import { useVerifiedSession } from './operator-session';
import type { TestLabEnvironmentView } from '../../src/test-lab-dashboard-contract';
import type { TestLabBinding } from '../../src/test-lab-lifecycle';
import type { TestLabLifecycleView } from '../../src/test-lab-lifecycle-store';
const rank=(role:string|null|undefined)=>({viewer:1,operator:2,admin:3,owner:4}[role as 'viewer']??0);
export function TestLabLifecyclePanel({project,environments,refresh}:{project:string;environments:TestLabEnvironmentView[];refresh:number}){
  const session=useVerifiedSession();
  const [version,setVersion]=useState(0),[environment,setEnvironment]=useState(''),[commit,setCommit]=useState(''),[issue,setIssue]=useState(''),[pr,setPr]=useState('');
  const [feedback,setFeedback]=useState('');const [pending,setPending]=useState(false);
  const identity=JSON.stringify([session?.sessionId,session?.user.userId,session?.user.globalRole,session?.user.projectRoles,project,version,refresh]);
  const [state,setState]=useState<{key:string;view:TestLabLifecycleView|null;error:boolean}>({key:'',view:null,error:false});
  const root='/api/dashboard/test-lab/lifecycle/projects/'+encodeURIComponent(project);
  useEffect(()=>{
    let cancelled=false;const controller=new AbortController();if(!session||!project)return ()=>controller.abort();
    void fetch(root,{credentials:'same-origin',cache:'no-store',signal:controller.signal}).then(async r=>{if(!r.ok)throw Error();const view=await r.json() as TestLabLifecycleView;if(!cancelled)setState({key:identity,view,error:false});}).catch(()=>{if(!cancelled)setState({key:identity,view:null,error:true});});
    return ()=>{cancelled=true;controller.abort();};
  },[identity,root,session,project]);
  const visible=state.key===identity?state:null,view=visible?.view;
  const canWrite=!!session?.csrfToken&&session.isFresh&&!pending;
  const operator=Math.max(rank(session?.user.globalRole),rank(session?.user.projectRoles[project]))>=2;
  const admin=Math.max(rank(session?.user.globalRole),rank(session?.user.projectRoles[project]))>=3;
  const globalAdmin=rank(session?.user.globalRole)>=3;
  const reg=view?.registrations.find(r=>r.binding.environmentId===environment);
  const available=(id:string)=>environments.some(e=>e.environmentId===id&&e.projectKey===project&&e.availability==='available');
  async function act(method:string,path:string,body:object,description:string){
    if(!session?.csrfToken||!canWrite||!window.confirm(description))return;
    setPending(true);setFeedback('');
    try{const r=await fetch(root+path,{method,headers:{'Content-Type':'application/json','x-csrf-token':session.csrfToken},credentials:'same-origin',cache:'no-store',body:JSON.stringify(body)});if(!r.ok)throw Error();setFeedback('Request recorded. No VM has been contacted.');}
    catch{setFeedback('Action not confirmed. Refresh to inspect current state before retrying.');}
    finally{setPending(false);setVersion(v=>v+1);}
  }
  function configure(enabled:boolean){
    const previous=reg?.binding.registrationVersion??0;
    const binding:TestLabBinding={projectKey:project,environmentId:environment,registrationVersion:previous+1,profile:'backup-alert-readiness-v1',commit:enabled?commit:reg!.binding.commit,issue:enabled?Number(issue):reg!.binding.issue,pr:enabled?Number(pr):reg!.binding.pr};
    void act('PUT','/environments/'+encodeURIComponent(environment),{binding,enabled,expectedVersion:previous,confirmed:true},(enabled?'Register reviewed offline revision ':'Disable registration ')+environment+'? No VM access is granted.');
  }
  return <section className="test-lab-section" aria-label="Offline test requests"><h2>Offline test requests <Badge>Runner not connected</Badge></h2>
    <p className="muted">Request and approve a fixed offline profile. Actual execution requires a separately approved runner connection; no automatic dispatch.</p>
    {!project?<p className="muted">Select one authorized Project to manage test requests.</p>:!session||visible?.error?<StateView kind="error" title="Test requests unavailable" body="Refresh after checking your verified session and Project authorization."/>:!view?<StateView kind="loading" title="Loading requests" body="Reading scoped registration and request records."/>:<>
      {globalAdmin&&<article className="test-lab-card"><h3>Register reviewed offline profile</h3>
        <div className="test-lab-filters"><label>Environment<select value={environment} onChange={e=>{setEnvironment(e.target.value);const r=view.registrations.find(q=>q.binding.environmentId===e.target.value);setCommit(r?.binding.commit??'');setIssue(r?String(r.binding.issue):'');setPr(r?String(r.binding.pr):'');}}><option value="">Choose environment</option>{[...new Set([...environments.map(e=>e.environmentId),...view.registrations.map(r=>r.binding.environmentId)])].map(id=><option key={id}>{id}</option>)}</select></label>
          <label>Reviewed commit<input value={commit} onChange={e=>setCommit(e.target.value)} maxLength={40} placeholder="40-character commit SHA"/></label>
          <label>Issue<input inputMode="numeric" value={issue} onChange={e=>setIssue(e.target.value)} maxLength={10}/></label>
          <label>PR<input inputMode="numeric" value={pr} onChange={e=>setPr(e.target.value)} maxLength={10}/></label></div>
        <div className="test-lab-toolbar"><button type="button" className="secondary-button" disabled={!canWrite||!available(environment)||!/^[a-f0-9]{40}$/.test(commit)||!/^\d+$/.test(issue)||!/^\d+$/.test(pr)||Number(issue)<1||Number(pr)<1} onClick={()=>configure(true)}>Register revision</button>
        <button type="button" className="secondary-button" disabled={!canWrite||!reg?.enabled} onClick={()=>configure(false)}>Disable registration</button></div></article>}
      {!view.registrations.length?<p className="muted">No authorized runner registration.</p>:<div className="test-lab-grid">{view.registrations.map(r=><article key={r.binding.environmentId} className="test-lab-card"><div className="test-lab-card-heading"><h3>{r.binding.environmentId}</h3><Badge tone={r.enabled?'success':'warning'}>{r.enabled?'Registered':'Disabled'}</Badge></div><dl><dt>Reviewed commit</dt><dd className="mono">{r.binding.commit}</dd><dt>Revision</dt><dd>{r.binding.registrationVersion}</dd><dt>Issue / PR</dt><dd>#{r.binding.issue} / #{r.binding.pr}</dd><dt>Profile</dt><dd>{r.binding.profile}</dd></dl>
        {operator&&<button type="button" className="secondary-button" disabled={!canWrite||!r.enabled||!available(r.binding.environmentId)||view.requests.some(q=>q.binding.environmentId===r.binding.environmentId&&!['passed','failed','cancelled'].includes(q.status))} onClick={()=>void act('POST','/requests',{binding:r.binding,confirmed:true},'Record offline test request for '+r.binding.environmentId+' and reviewed commit '+r.binding.commit+'?')}>Request offline test</button>}</article>)}</div>}
      {!view.requests.length?<p className="muted">No recorded test requests.</p>:<div className="test-lab-grid">{view.requests.map(r=><article key={r.runId} className="test-lab-card"><div className="test-lab-card-heading"><h3>{r.runId}</h3><Badge>{r.status}</Badge></div><dl><dt>Environment</dt><dd>{r.binding.environmentId}</dd><dt>Commit</dt><dd className="mono">{r.binding.commit}</dd><dt>Profile</dt><dd>{r.binding.profile}</dd><dt>Cleanup</dt><dd>{r.cleanup}</dd></dl><div className="test-lab-toolbar">
        {admin&&r.status==='requested'&&<button type="button" className="secondary-button" disabled={!canWrite||!available(r.binding.environmentId)} onClick={()=>void act('POST','/requests/'+r.runId+'/approve',{binding:r.binding,revision:r.revision,confirmed:true},'Approve exact offline test request '+r.runId+'? Runner is not connected.')}>Approve request</button>}
        {operator&&!['passed','failed','cancelled','stop-requested'].includes(r.status)&&<button type="button" className="secondary-button" disabled={!canWrite} onClick={()=>void act('POST','/requests/'+r.runId+'/stop',{revision:r.revision,confirmed:true},'Request stop for '+r.runId+'? This does not certify cleanup.')}>Request stop</button>}
        </div></article>)}</div>}
      <div className="test-lab-toolbar"><button type="button" className="secondary-button" onClick={()=>setVersion(v=>v+1)}>Refresh requests</button>{feedback&&<span role="status">{feedback}</span>}</div>
    </>}
  </section>;
}
