import {estimateCapacityTokens} from './provider-capacity-runtime.js';
import type {Pool,PoolClient} from 'pg';
import {accountSupportsModel} from './agent-assignments.js';
import {readAccount,readEligibleModel,findCapacityPolicy,adapterProvider,verifiedProviderOutage,providerCapacityKey} from './provider-capacity-admission.js';
import {readCapacityForAdmission} from './provider-capacity-store.js';
import {resolveRunPolicy} from './project-policy-store.js';
import {modelPolicyViolation} from './provider-policy.js';
import {getRoleContract,resolvePinnedRoleVersion,validateRoleLaunch} from './role-contract.js';
import {hasGlobalPermission,type UserPrincipal} from './auth.js';
import {defaultFallbackSettings,validateFallbackSettings,verifiedFallbackReasons,type FallbackCandidateSetting,type FallbackSettings,type FallbackDenialProof,type FallbackRole} from './provider-fallback-policy.js';
import type {RunIdentity} from './contracts.js';
import type {DecisionRequest} from './human-decision.js';
import type {WorkPriority} from './provider-capacity.js';

type Db=Pick<PoolClient,'query'>;
interface BoundCandidate extends FallbackCandidateSetting {accountId:string;connectionRevision:string;validationId:string;provider:string}
interface SettingsRow {revision:number;mode:FallbackSettings['mode'];candidates:BoundCandidate[];actor:string}
interface Proposal {denial_call_id:string;jira_key:string;run:number;execution_id:string;role:FallbackRole;settings_revision:number;mode:'controlled'|'automatic';candidate:BoundCandidate;account_id:string}
interface Pristine {agent:string;model:string;account_alias:string;model_provider:string;assignment:unknown;native_account_id:string;requested_provider:string;reviewer_provider:string;reserved_cost_micros:string}
export interface FallbackProposal {mode:'controlled'|'automatic';request:DecisionRequest;denialCallId:string}
const settingsLock=7_391_416;
async function transaction<T>(pool:Pool,fn:(client:PoolClient)=>Promise<T>):Promise<T>{
 const client=await pool.connect();try{await client.query('BEGIN');const result=await fn(client);await client.query('COMMIT');return result;}catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}
async function activeSettings(db:Db):Promise<SettingsRow>{
 const {rows}=await db.query<SettingsRow>('SELECT revision,mode,candidates,actor FROM provider_fallback_settings_versions ORDER BY revision DESC LIMIT 1');
 return rows[0]??{...defaultFallbackSettings(),candidates:[],actor:'system-default'};
}
export async function readProviderFallbackSettings(db:Db):Promise<FallbackSettings>{
 const {revision,mode,candidates}=await activeSettings(db);return {revision,mode,candidates:candidates.map(({role,adapter,model,accountAlias})=>({role,adapter,model,accountAlias}))};
}
async function bindCandidate(db:Db,c:FallbackCandidateSetting):Promise<BoundCandidate|null>{
 const provider=adapterProvider(c.adapter);if(!provider)return null;
 const account=await readAccount(db,c.adapter,c.accountAlias);const model=await readEligibleModel(db,c.adapter,c.model,'subscription');
 if(!account || account.billing.choice!=='subscription' || !accountSupportsModel(account.evidence,c.model) || !model || model.provider!==provider)return null;
 const {rows}=await db.query<{tier:'cheap'|'mid'|'top';execution:{protocol?:string;modelConfigId?:string}}>(`SELECT tier,execution FROM agent_assignment_decision_options WHERE role=$1 AND agent=$2 AND model=$3 AND model_provider=$4 AND operator_selectable`,[c.role,c.adapter,c.model,provider]);
 if(rows.length!==1 || rows[0].execution.protocol!=='acp' || !rows[0].execution.modelConfigId)return null;
 try{validateRoleLaunch(getRoleContract(c.role),{provider:c.adapter,model:c.model,tier:rows[0].tier,promptCount:1});}catch{return null;}
 return {...c,provider,accountId:account.account_id,connectionRevision:account.connection_revision,validationId:account.validation_id};
}
export async function changeProviderFallbackSettings(pool:Pool,input:unknown,expectedRevision:number,actor:UserPrincipal):Promise<FallbackSettings|null>{
 if(actor.kind!=='user'||!hasGlobalPermission(actor,'admin')||!Number.isInteger(expectedRevision)||expectedRevision<0)return null;
 const age=Date.now()-Date.parse(actor.authenticatedAt);if(!Number.isFinite(age)||age<0||age>15*60_000)return null;
 const setting=validateFallbackSettings(input);
 return transaction(pool,async client=>{
  await client.query('SELECT pg_advisory_xact_lock($1)',[settingsLock]);const current=await activeSettings(client);
  if(current.revision!==expectedRevision)return null;
  const candidates:BoundCandidate[]=[];
  for(const candidate of setting.candidates){const bound=await bindCandidate(client,candidate);if(!bound)return null;candidates.push(bound);}
  const revision=current.revision+1;
  await client.query('INSERT INTO provider_fallback_settings_versions(revision,mode,candidates,actor) VALUES($1,$2,$3::jsonb,$4)',[revision,setting.mode,JSON.stringify(candidates),actor.actor]);
  return {revision,mode:setting.mode,candidates:setting.candidates};
 });
}
/** The denial, zero-cost settled reservation and exact execution must be corroborated in the DB.
 * Any model call across any attempt of the affected step (even unknown/unfinished) blocks rebinding.
 * Existing plan/implementation evidence and cancellations block it too. */
async function pristine(db:Db,run:RunIdentity,proof:FallbackDenialProof):Promise<Pristine|null>{
 if(!verifiedFallbackReasons.includes(proof.reason as typeof verifiedFallbackReasons[number]))return null;
 const step=proof.role==='planner'?4:5;
 const {rows}=await db.query<Pristine>(`SELECT p.agent,p.model,p.account_alias,p.model_provider,p.assignment,d.account_id AS native_account_id,COALESCE(c.requested_provider,p.model_provider) AS requested_provider,
   reviewer.model_provider AS reviewer_provider,b.reserved_cost_micros::text
   FROM model_call_admission_denials d JOIN step_budget_reservations b USING(reservation_id)
   LEFT JOIN provider_capacity_steps c ON c.native_call_id=d.call_id AND c.budget_reservation_id=b.reservation_id
   JOIN run_agent_assignment_pins p ON p.jira_key=b.jira_key AND p.run=b.run AND p.role=d.role
   JOIN run_agent_assignment_pins reviewer ON reviewer.jira_key=b.jira_key AND reviewer.run=b.run AND reviewer.role='reviewer'
   JOIN subscription_accounts a ON a.provider=p.agent AND a.account_alias=p.account_alias AND a.account_id=d.account_id AND a.connection_revision=d.connection_revision AND a.validation_id=d.validation_id
   WHERE d.call_id=$1 AND d.execution_id=$2 AND d.role=$3 AND d.reason=$4 AND b.jira_key=$5 AND b.run=$6 AND b.step_number=$7
   AND b.status='settled' AND b.actual_cost_micros=0 AND b.terminal_outcome='failed' AND b.billing_mode='subscription'
   AND d.adapter=p.agent AND d.model=p.model AND (d.reason='verified-provider-outage' OR (c.lifecycle_status='blocked' AND c.billing_choice='subscription' AND c.hold_reason=d.reason AND c.assigned_model=p.model AND c.native_account_id=d.account_id AND c.retry_after>clock_timestamp()))
   AND a.billing->>'choice'='subscription' AND subscription_project_authorized(a.account_id,split_part(b.jira_key,'-',1))
   AND NOT EXISTS(SELECT 1 FROM model_call_costs m JOIN step_budget_reservations s USING(reservation_id) WHERE s.jira_key=b.jira_key AND s.run=b.run AND s.step_number=b.step_number)
   AND NOT EXISTS(SELECT 1 FROM step_budget_reservations s WHERE s.jira_key=b.jira_key AND s.run=b.run AND (s.status='reserved' OR (s.step_number=b.step_number AND s.attempt>b.attempt)))
   AND NOT EXISTS(SELECT 1 FROM run_provider_fallback_bindings f WHERE f.jira_key=b.jira_key AND f.run=b.run AND f.role=d.role)
   AND NOT EXISTS(SELECT 1 FROM run_artifacts a WHERE a.jira_key=b.jira_key AND a.run=b.run AND a.artifact_type IN ('branch','pull-request'))
   AND NOT EXISTS(SELECT 1 FROM run_cancellations x WHERE x.jira_key=b.jira_key AND x.run=b.run AND x.recovered_at IS NULL)
   AND NOT EXISTS(SELECT 1 FROM task_plans t WHERE d.role='planner' AND t.jira_key=b.jira_key AND t.run=b.run)
   AND NOT EXISTS(SELECT 1 FROM acceptance_test_runs t WHERE d.role='implementer' AND t.jira_key=b.jira_key AND t.run=b.run)
   AND NOT EXISTS(SELECT 1 FROM implementation_runs i WHERE d.role='implementer' AND i.jira_key=b.jira_key AND i.run=b.run AND (i.checkpoints<>'{}'::jsonb OR i.model_usage<>'{}'::jsonb OR i.pull_request NOT IN ('{}'::jsonb,'null'::jsonb) OR i.branch IS NOT NULL OR i.base_ref IS NOT NULL))`,[proof.callId,run.executionId,proof.role,proof.reason,run.jiraKey,run.run,step]);
 const source=rows.length===1?rows[0]:null;
 if(source && proof.reason==='verified-provider-outage' && !await verifiedProviderOutage(db,source.model_provider))return null;
 return source;
}
/** Lock the primary policy before reading its current pace state, so an operator
 * pace update and fallback proposal/binding commit have a single ordering. A
 * historical denial (including a genuine pre-dispatch outage) cannot supersede
 * a current pending, stop-all, or applicable low-priority pace decision. */
async function activePrimaryCapacity(db:Db,run:RunIdentity,source:Pristine,proof:FallbackDenialProof):Promise<string|null>{
 const accountKey=providerCapacityKey(source.model_provider,source.native_account_id);
 const {rows}=await db.query<{provider:string}>(`SELECT provider FROM provider_capacity_policies
   WHERE provider=ANY($1::text[]) ORDER BY (provider=$2) DESC LIMIT 1 FOR UPDATE`,[[accountKey,source.model_provider],accountKey]);
 const primary=rows[0]?.provider;
 if(!primary || (proof.reason!=='verified-provider-outage' && primary!==source.requested_provider))return null;
 const priorityRows=await db.query<{priority:string}>('SELECT priority FROM task_scheduler_tasks WHERE jira_key=$1 AND run=$2',[run.jiraKey,run.run]);
 const raw=priorityRows.rows[0]?.priority;
 const priority:WorkPriority=raw==='highest'?'critical':raw==='high'?'high':raw==='low'||raw==='lowest'?'low':'normal';
 const observation=await readCapacityForAdmission(db,primary,new Date(),priority);
 if(!observation || ['paused-for-pace-decision','stopped-by-pace-decision','postponed-low-priority'].includes(observation.status))return null;
 return primary;
}
async function recheckCandidate(db:Db,run:RunIdentity,source:Pristine,primaryCapacity:string,c:BoundCandidate):Promise<boolean>{
 const grant=await db.query<{allowed:boolean}>(`SELECT subscription_project_authorized($1,split_part($2,'-',1)) AS allowed`,[c.accountId,run.jiraKey]);
 if(grant.rows[0]?.allowed!==true)return false;
 const bound=await bindCandidate(db,c);
 if(!bound || bound.accountId!==c.accountId || bound.connectionRevision!==c.connectionRevision || bound.validationId!==c.validationId || bound.provider!==c.provider || bound.accountId===source.native_account_id)return false;
 // Reviewer independence remains mandatory; no implicit consent to use a different provider.
 if(c.role==='implementer' && c.provider===source.reviewer_provider)return false;
 try{resolvePinnedRoleVersion(source.assignment,c.role);}catch{return false;}
 const model=await readEligibleModel(db,c.adapter,c.model,'subscription');const policy=await resolveRunPolicy(db,run);
 if(!model || modelPolicyViolation(policy,{provider:c.provider,model:c.model,free:model.is_free}) || (policy.confidential&&model.trains_on_customer_data))return false;
 const capacity=await findCapacityPolicy(db,c.provider,c.accountId);
 // Never escape a shared exhausted provider policy by selecting another account under the same policy.
 if(!capacity||capacity.provider===primaryCapacity)return false;
 const estimate=estimateCapacityTokens(Number(source.reserved_cost_micros),{inputMicrosPerMillionTokens:Number(model.input_price_micro_usd_per_million),outputMicrosPerMillionTokens:Number(model.output_price_micro_usd_per_million)});
 if(!estimate)return false;
 const observation=await readCapacityForAdmission(db,capacity.provider,new Date(),'normal',estimate);
 return observation?.status==='allowed';
}
function publicProposal(row:Proposal,evidenceUrl:string):FallbackProposal {
 return {mode:row.mode,denialCallId:row.denial_call_id,request:{gate:'provider-fallback',revision:row.denial_call_id,
  reason:`Verified subscription quota hold before dispatch. Switch ${row.role} to ${row.candidate.adapter}/${row.candidate.model} (${row.candidate.accountAlias}), settings revision ${row.settings_revision}, with fresh budget and capacity admission.`,evidenceUrl,actions:['approve','reject']}};
}
export async function prepareProviderFallback(pool:Pool,run:RunIdentity,proof:FallbackDenialProof,evidenceUrl:string):Promise<{mode:FallbackSettings['mode'];proposal:FallbackProposal|null}>{
 return transaction(pool,async client=>{
  await client.query('SELECT pg_advisory_xact_lock($1)',[settingsLock]);const config=await activeSettings(client);
  if(config.mode==='new-run')return {mode:config.mode,proposal:null};
  const source=await pristine(client,run,proof);if(!source)return {mode:config.mode,proposal:null};
  const primaryCapacity=await activePrimaryCapacity(client,run,source,proof);if(!primaryCapacity)return {mode:config.mode,proposal:null};
  const existing=await client.query<Proposal>('SELECT * FROM run_provider_fallback_requests WHERE denial_call_id=$1',[proof.callId]);
  if(existing.rows[0])return {mode:config.mode,proposal:existing.rows[0].settings_revision===config.revision?publicProposal(existing.rows[0],evidenceUrl):null};
  // Project order narrows only same-provider already-explicitly approved alternatives. It cannot add a candidate, bypass shared quotas or change billing.
  const {rows:priority}=await client.query<{ordered_accounts:string[]}>(`SELECT ordered_accounts FROM project_subscription_priority WHERE project_key=split_part($1,'-',1)`,[run.jiraKey]);
  const order=priority[0]?.ordered_accounts??[];
  const rank=(c:BoundCandidate)=>{const i=order.indexOf(c.accountId);return i<0?Number.MAX_SAFE_INTEGER:i;};
  const sameProvider=config.candidates.filter(c=>c.provider===source.model_provider&&c.role===proof.role).sort((a,b)=>rank(a)-rank(b));
  const candidates=config.candidates.map(c=>c.provider===source.model_provider&&c.role===proof.role?sameProvider.shift()!:c);
  for(const candidate of candidates){
   if(candidate.role!==proof.role || !await recheckCandidate(client,run,source,primaryCapacity,candidate))continue;
   const {rows}=await client.query<Proposal>(`INSERT INTO run_provider_fallback_requests(denial_call_id,jira_key,run,execution_id,role,settings_revision,mode,candidate,account_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9) RETURNING *`,[proof.callId,run.jiraKey,run.run,run.executionId,proof.role,config.revision,config.mode,JSON.stringify(candidate),candidate.accountId]);
   return {mode:config.mode,proposal:publicProposal(rows[0],evidenceUrl)};
  }
  return {mode:config.mode,proposal:null};
 });
}
export async function applyProviderFallback(pool:Pool,run:RunIdentity,proof:FallbackDenialProof):Promise<boolean>{
 return transaction(pool,async client=>{
  await client.query('SELECT pg_advisory_xact_lock($1)',[settingsLock]);
  // Retried activity after lost ack is idempotent; exact execution and immutable denial bind it.
  const prior=await client.query('SELECT 1 FROM run_provider_fallback_bindings WHERE denial_call_id=$1 AND jira_key=$2 AND run=$3 AND execution_id=$4',[proof.callId,run.jiraKey,run.run,run.executionId]);if(prior.rows.length)return true;
  const config=await activeSettings(client);const {rows}=await client.query<Proposal>('SELECT * FROM run_provider_fallback_requests WHERE denial_call_id=$1 AND jira_key=$2 AND run=$3 AND execution_id=$4 AND role=$5',[proof.callId,run.jiraKey,run.run,run.executionId,proof.role]);
  const proposal=rows[0];if(!proposal||proposal.settings_revision!==config.revision||proposal.mode!==config.mode)return false;
  let actor=config.actor;
  if(config.mode==='controlled'){
   const decision=await client.query<{actor:string}>(`SELECT actor FROM human_decisions WHERE jira_key=$1 AND run=$2 AND execution_id=$3 AND gate='provider-fallback' AND revision=$4 AND decision_round=1 AND action='approve' AND channel IN ('dashboard','slack')`,[run.jiraKey,run.run,run.executionId,proof.callId]);
   if(decision.rows.length!==1)return false;actor=decision.rows[0].actor;
  }
  const authorized=await client.query<{allowed:boolean}>('SELECT can_apply_provider_fallback($1,$2,$3) AS allowed',[actor,run.jiraKey.split('-',1)[0],config.mode==='automatic']);
  if(authorized.rows[0]?.allowed!==true)return false;
  const source=await pristine(client,run,proof);if(!source)return false;
  const primaryCapacity=await activePrimaryCapacity(client,run,source,proof);if(!primaryCapacity||!await recheckCandidate(client,run,source,primaryCapacity,proposal.candidate))return false;
  const c=proposal.candidate;
  await client.query(`INSERT INTO run_provider_fallback_bindings(jira_key,run,role,denial_call_id,execution_id,agent,model,model_provider,account_alias,account_id,connection_revision,validation_id,settings_revision,actor)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,[run.jiraKey,run.run,proof.role,proof.callId,run.executionId,c.adapter,c.model,c.provider,c.accountAlias,c.accountId,c.connectionRevision,c.validationId,config.revision,actor]);
  return true;
 });
}
