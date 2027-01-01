export const fallbackModes = ['new-run', 'controlled', 'automatic'] as const;
export type FallbackMode = typeof fallbackModes[number];
export type FallbackRole = 'planner' | 'implementer';
export interface FallbackCandidateSetting {role:FallbackRole;adapter:'codex'|'claude-code';model:string;accountAlias:string}
export interface FallbackSettings {revision:number;mode:FallbackMode;candidates:FallbackCandidateSetting[]}
export function defaultFallbackSettings(): FallbackSettings {return {revision:0,mode:'controlled',candidates:[]};}
export function validateFallbackSettings(input:unknown): Omit<FallbackSettings,'revision'> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid fallback settings');
  const value=input as Record<string,unknown>;
  if (Object.keys(value).some(key=>!['mode','candidates'].includes(key)) || !fallbackModes.includes(value.mode as FallbackMode) || !Array.isArray(value.candidates) || value.candidates.length>12) throw new Error('Invalid fallback settings');
  const candidates:FallbackCandidateSetting[]=[];
  const seen=new Set<string>();
  for(const candidate of value.candidates){
    const c=candidate as Record<string,unknown>;
    if(!c || typeof c!=='object' || Object.keys(c).some(key=>!['role','adapter','model','accountAlias'].includes(key)) || !['planner','implementer'].includes(String(c.role)) || !['codex','claude-code'].includes(String(c.adapter)) || typeof c.model!=='string' || !/^[a-zA-Z0-9._ -]{1,120}$/.test(c.model) || typeof c.accountAlias!=='string' || !/^[a-zA-Z0-9.@_+ -]{1,120}$/.test(c.accountAlias)) throw new Error('Invalid fallback candidate');
    const normalized=c as unknown as FallbackCandidateSetting;
    const key=JSON.stringify([normalized.role,normalized.adapter,normalized.model,normalized.accountAlias]);
    if(seen.has(key))throw new Error('Duplicate fallback candidate');
    seen.add(key);candidates.push(normalized);
  }
  return {mode:value.mode as FallbackMode,candidates};
}
export const verifiedFallbackReasons=['five-hour-window-full','provider-limit-error','interactive-reserve-reached','verified-provider-outage'] as const;
export interface FallbackDenialProof {callId:string;role:FallbackRole;reason:string}
/** Only the host's typed pre-prompt denial can request a lookup. The database must independently attest it. */
export function fallbackDenialProof(error:unknown,step:string):FallbackDenialProof|null {
  if(step!=='plan' && step!=='implement')return null;
  let cause=error;
  for(let depth=0; depth<5 && cause && typeof cause==='object';depth++){
    const e=cause as {type?:unknown;details?:unknown;cause?:unknown};
    if(e.type==='ProviderCapacityHeld'){
      const detail=Array.isArray(e.details)?e.details[0] as {firstPrompt?:unknown;reason?:unknown;denialCallId?:unknown}:undefined;
      if(!detail || detail.firstPrompt!==true || !verifiedFallbackReasons.includes(detail.reason as typeof verifiedFallbackReasons[number]) || typeof detail.denialCallId!=='string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(detail.denialCallId))return null;
      return {callId:detail.denialCallId,role:step==='plan'?'planner':'implementer',reason:String(detail.reason)};
    }
    cause=e.cause;
  }
  return null;
}
