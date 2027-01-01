import type { FastifyInstance, FastifyRequest } from 'fastify';
import { hasGlobalPermission, hasScope } from './auth';
import { backupAlertDeliveryScope, digestPattern, validBoundSettlement, type BackupDeliveryBinding, type BackupDeliveryStore, type BoundSettlement } from './backup-alert-delivery-binding';
import { digestIdentifier } from './telemetry';

const messages = {
  stale:'No successful encrypted backup has been recorded within 26 hours. Check maintenance assurance.',
  failed:'An encrypted backup attempt failed. Check maintenance assurance.',
  'offsite-failed':'An encrypted off-site backup copy failed. Check local protection and maintenance assurance.',
  'checkpoint-stale':'No complete authenticated paired recovery checkpoint has been recorded within 26 hours. Check maintenance assurance.',
  'checkpoint-failed':'A coherent recovery checkpoint attempt failed. Check maintenance assurance.',
} as const;
type AlertType=keyof typeof messages;
const uuid='^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$';
const paths = new Set(['/maintenance/backup-alerts/claim','/maintenance/backup-alerts/settle']);
export function isBackupAlertDeliveryRoute(method:string,path:string){return method==='POST'&&paths.has(path);}
function isAllowed(request:FastifyRequest,binding:BackupDeliveryBinding|null){
  const principal=request.auth;
  return principal?.kind==='service'&&hasGlobalPermission(principal,'admin')&&
    principal.scopes.length===1&&hasScope(principal,backupAlertDeliveryScope)&&
    (binding===null||principal.tokenId===binding.tokenId);
}

/** Private pull/settle only. Receipt references are an attestation by the
 * separately authorized consumer, not independent proof of provider delivery. */
export async function registerBackupAlertDeliveryApi(app:FastifyInstance,options:{
  store:BackupDeliveryStore;
  binding:BackupDeliveryBinding|null;
  audit:(event:Record<string,unknown>)=>void;
  now?:()=>Date;
}){
  const now=options.now??(()=>new Date());
  const audit=(request:FastifyRequest,action:string,outcome:string,notificationId?:string)=>{
    try{options.audit({event:'maintenance.backup-alert.'+action,outcome,
      actorRef:request.auth?digestIdentifier(request.auth.actor):undefined,
      ...(notificationId?{notificationId,destinationClass:'approved-backup-alert'}:{})});}catch{/* Audit sink is nonblocking. */}
  };
  app.post('/maintenance/backup-alerts/claim',async(request,reply)=>{
    reply.header('cache-control','no-store');
    if(!isAllowed(request,options.binding)){audit(request,'claim','denied');return reply.code(request.auth?403:401).send({message:'Dedicated backup delivery service authorization required.'});}
    if(!options.binding)return reply.code(503).send({message:'Backup delivery is disabled.'});
    // Do not accept an operator destination or any payload from callers.
    if(request.body!==undefined&&(request.body===null||typeof request.body!=='object'||Array.isArray(request.body)||Object.keys(request.body).length!==0))return reply.code(400).send({message:'Empty claim body required.'});
    try{
      const claim=await options.store.claim(options.binding,now());
      if(!claim)return reply.code(204).send();
      const type=claim.payload.type;
      if(typeof type!=='string'||!Object.hasOwn(messages,type)){
        audit(request,'claim','invalid-type');return reply.code(409).send({message:'Invalid backup notification type.'});
      }
      audit(request,'claim','claimed',claim.notificationId);
      return {notificationId:claim.notificationId,claimToken:claim.claimToken,claimedUntil:claim.claimedUntil,
        destinationRef:options.binding.destinationRef,senderRef:options.binding.senderRef,type,message:messages[type as AlertType]};
    }catch{audit(request,'claim','unavailable');return reply.code(503).send({message:'Backup notification claim unavailable.'});}
  });
  app.post<{Body:BoundSettlement}>('/maintenance/backup-alerts/settle',{
    preValidation:async(request,reply)=>{if(request.body&&Object.keys(request.body).some(k=>!['notificationId','claimToken','outcome','destinationRef','senderRef','receiptRef'].includes(k)))return reply.code(400).send({message:'Unexpected receipt field.'});},
    schema:{body:{type:'object',additionalProperties:false,required:['notificationId','claimToken','outcome','destinationRef','senderRef'],
      properties:{notificationId:{type:'string',pattern:uuid},claimToken:{type:'string',pattern:uuid},
        outcome:{type:'string',enum:['delivered','rejected','delivery-uncertain']},
        destinationRef:{type:'string',pattern:digestPattern},senderRef:{type:'string',pattern:digestPattern},receiptRef:{type:'string',pattern:digestPattern}}}},
  },async(request,reply)=>{
    reply.header('cache-control','no-store');
    if(!isAllowed(request,options.binding)){audit(request,'settle','denied');return reply.code(request.auth?403:401).send({message:'Dedicated backup delivery service authorization required.'});}
    if(!options.binding)return reply.code(503).send({message:'Backup delivery is disabled.'});
    if(!validBoundSettlement(options.binding,request.body))return reply.code(409).send({message:'Receipt or destination binding mismatch.'});
    try{
      const ok=await options.store.settle(options.binding,request.body,now());
      audit(request,'settle',ok?request.body.outcome:'not-current',request.body.notificationId);
      return reply.code(ok?200:409).send({settled:ok});
    }catch{audit(request,'settle','unavailable');return reply.code(503).send({message:'Backup notification acknowledgement unavailable.'});}
  });
}
