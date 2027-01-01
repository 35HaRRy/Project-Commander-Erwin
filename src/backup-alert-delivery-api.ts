import type { FastifyInstance, FastifyRequest } from 'fastify';
import { hasGlobalPermission, hasScope } from './auth';
import type { BackgroundNotificationStore, DeliveryOutcome } from './background-notifications';
import { backupAlertKind } from './maintenance-alerts';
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
interface Settlement { notificationId:string;claimToken:string;outcome:DeliveryOutcome }
function isAllowed(request:FastifyRequest){
  const principal=request.auth;
  return principal?.kind==='service'&&hasGlobalPermission(principal,'admin')&&hasScope(principal,'maintenance:write');
}

/** Pull-only private delivery boundary. No outgoing network client, Slack
 * transport, destination selection, new credentials, or arbitrary messages.
 * A separately approved consumer may claim sanitized alerts and acknowledge
 * its own attempt. Unknown/expired delivery is never automatically retried. */
export async function registerBackupAlertDeliveryApi(app:FastifyInstance,options:{
  store:Pick<BackgroundNotificationStore,'claim'|'settle'|'expireClaims'>;
  belongsToInstallationBackup:(id:string)=>Promise<boolean>;
  audit:(event:Record<string,unknown>)=>void;
  now?:()=>Date;
}){
  const now=options.now??(()=>new Date());
  const audit=(request:FastifyRequest,action:string,outcome:string)=>{
    try{options.audit({event:'maintenance.backup-alert.'+action,outcome,
      actorRef:request.auth?digestIdentifier(request.auth.actor):undefined});}catch{/* Audit sink is nonblocking. */}
  };
  app.post('/maintenance/backup-alerts/claim',async(request,reply)=>{
    reply.header('cache-control','no-store');
    if(!isAllowed(request)){audit(request,'claim','denied');return reply.code(request.auth?403:401).send({message:'Global maintenance service authorization required.'});}
    try{
      await options.store.expireClaims(backupAlertKind,now());
      const claim=await options.store.claim(backupAlertKind,now());
      if(!claim)return reply.code(204).send();
      if(!await options.belongsToInstallationBackup(claim.notificationId)){
        audit(request,'claim','scope-mismatch');return reply.code(409).send({message:'Invalid backup notification scope.'});
      }
      const type=claim.payload.type;
      if(typeof type!=='string'||!Object.hasOwn(messages,type)){
        await options.store.settle(claim.notificationId,claim.claimToken,'delivery-uncertain',now());
        audit(request,'claim','invalid-type');return reply.code(409).send({message:'Invalid backup notification type.'});
      }
      audit(request,'claim','claimed');
      return {notificationId:claim.notificationId,claimToken:claim.claimToken,type,message:messages[type as AlertType]};
    }catch{audit(request,'claim','unavailable');return reply.code(503).send({message:'Backup notification claim unavailable.'});}
  });
  app.post<{Body:Settlement}>('/maintenance/backup-alerts/settle',{
    schema:{body:{type:'object',additionalProperties:false,required:['notificationId','claimToken','outcome'],
      properties:{notificationId:{type:'string',pattern:uuid},claimToken:{type:'string',pattern:uuid},
        outcome:{type:'string',enum:['delivered','rejected','delivery-uncertain']}}}},
  },async(request,reply)=>{
    reply.header('cache-control','no-store');
    if(!isAllowed(request)){audit(request,'settle','denied');return reply.code(request.auth?403:401).send({message:'Global maintenance service authorization required.'});}
    try{
      const {notificationId,claimToken,outcome}=request.body;
      // The scope is immutable. Never allow this endpoint to settle an
      // unrelated notification even if its opaque claim token was obtained.
      const ok=await options.belongsToInstallationBackup(notificationId)&&await options.store.settle(notificationId,claimToken,outcome,now());
      audit(request,'settle',ok?outcome:'not-current');
      return reply.code(ok?200:409).send({settled:ok});
    }catch{audit(request,'settle','unavailable');return reply.code(503).send({message:'Backup notification acknowledgement unavailable.'});}
  });
}
