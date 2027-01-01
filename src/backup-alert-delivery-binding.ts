import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { DeliveryOutcome, DeliveryState } from './background-notifications';

export const digestRef = (value:string) => createHash('sha256').update(value).digest('hex');
export const digestPattern = '^[a-f0-9]{64}$';
const digest = new RegExp(digestPattern);
export const backupAlertDeliveryScope = 'backup-alert:deliver' as const;
export interface BackupDeliveryBinding { tokenId:string; destinationRef:string; senderRef:string }
export interface BoundClaim { notificationId:string; claimToken:string; payload:Record<string,unknown>; claimedUntil:string }
export interface BoundSettlement { notificationId:string; claimToken:string; outcome:DeliveryOutcome; receiptRef?:string; destinationRef:string; senderRef:string }
export interface BackupDeliveryStore {
  claim(binding:BackupDeliveryBinding,now:Date):Promise<BoundClaim|null>;
  settle(binding:BackupDeliveryBinding,input:BoundSettlement,now:Date):Promise<boolean>;
}
/** No endpoint, provider, token or transport configuration is accepted. The
 * independently authorized operator supplies only opaque binding identifiers. */
export function parseBackupDeliveryBinding(raw:string|undefined):BackupDeliveryBinding|null {
  if(!raw)return null;
  try {
    const value=JSON.parse(raw) as BackupDeliveryBinding;
    if(!value||Object.keys(value).sort().join(',')!=='destinationRef,senderRef,tokenId'||
      typeof value.tokenId!=='string'||!/^[A-Za-z0-9._:-]{1,100}$/.test(value.tokenId)||
      typeof value.destinationRef!=='string'||!digest.test(value.destinationRef)||
      typeof value.senderRef!=='string'||!digest.test(value.senderRef))return null;
    return value;
  }catch{return null;}
}
export function validBoundSettlement(binding:BackupDeliveryBinding,input:BoundSettlement):boolean {
  return input.destinationRef===binding.destinationRef&&input.senderRef===binding.senderRef&&
    (input.outcome==='delivered'?typeof input.receiptRef==='string'&&digest.test(input.receiptRef):
      ['rejected','delivery-uncertain'].includes(input.outcome)&&input.receiptRef===undefined);
}
/** Only an exact repeated receipt is idempotent. Once uncertainty arises,
 * never put the alert back in a dispatchable state; a late positive receipt
 * for the same retained claim can settle it without any resend. */
export function settlementDecision(prior:DeliveryOutcome|null,priorReceipt:string|null,state:DeliveryState,claimCurrent:boolean,expired:boolean,input:BoundSettlement):'apply'|'duplicate'|'deny' {
  if(prior==='delivered'||prior==='rejected')return prior===input.outcome&&priorReceipt===(input.receiptRef??null)?'duplicate':'deny';
  if(prior==='delivery-uncertain'&&input.outcome==='delivery-uncertain')return 'duplicate';
  if(!claimCurrent||!['delivering','uncertain'].includes(state))return 'deny';
  if((prior==='delivery-uncertain'||state==='uncertain'||expired)&&input.outcome==='rejected')return 'deny';
  return 'apply';
}
async function tx<T>(pool:Pick<Pool,'connect'>,work:(db:PoolClient)=>Promise<T>):Promise<T>{
  const db=await pool.connect();
  try{await db.query('BEGIN');const result=await work(db);await db.query('COMMIT');return result;}
  catch(error){await db.query('ROLLBACK');throw error;}finally{db.release();}
}
/** Private server-side state only: no outbound transport or recipient chooser. */
export function pgBackupDeliveryStore(pool:Pick<Pool,'connect'>):BackupDeliveryStore{
  return {
    async claim(binding,now){return tx(pool,async db=>{
      await db.query(`UPDATE background_notifications SET state='uncertain',last_error='worker-interrupted',updated_at=$1
        WHERE kind='backup-health' AND scope_key='installation' AND state='delivering' AND claimed_until<=$1`,[now]);
      const token=randomUUID(), until=new Date(now.getTime()+120000);
      const {rows}=await db.query<{notification_id:string;payload:Record<string,unknown>}>(`WITH next_notification AS (
        SELECT notification_id FROM background_notifications n WHERE kind='backup-health' AND scope_key='installation'
        AND state='pending' AND (attempts=0 OR available_at<=$1)
        AND payload->>'type' IN ('stale','failed','offsite-failed','checkpoint-stale','checkpoint-failed')
        AND NOT EXISTS (SELECT 1 FROM backup_alert_delivery_attempts a WHERE a.notification_id=n.notification_id
          AND (a.consumer_ref<>$4 OR a.destination_ref<>$5 OR a.sender_ref<>$6))
        ORDER BY available_at,created_at,notification_id LIMIT 1 FOR UPDATE SKIP LOCKED)
        UPDATE background_notifications n SET state='delivering',claim_token=$2,claimed_until=$3,attempts=attempts+1,updated_at=$1
        FROM next_notification WHERE n.notification_id=next_notification.notification_id RETURNING n.notification_id,n.payload`,[now,token,until,digestRef(binding.tokenId),binding.destinationRef,binding.senderRef]);
      if(!rows[0])return null;
      await db.query(`INSERT INTO backup_alert_delivery_attempts(notification_id,claim_ref,consumer_ref,destination_ref,sender_ref,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$6)`,[rows[0].notification_id,digestRef(token),digestRef(binding.tokenId),binding.destinationRef,binding.senderRef,now]);
      return {notificationId:rows[0].notification_id,claimToken:token,payload:rows[0].payload,claimedUntil:until.toISOString()};
    });},
    async settle(binding,input,now){
      if(!validBoundSettlement(binding,input))return false;
      try{return await tx(pool,async db=>{
        const {rows}=await db.query<{outcome:DeliveryOutcome|null;receipt_ref:string|null;state:DeliveryState;claim_token:string|null;claimed_until:Date|null}>(`SELECT a.outcome,a.receipt_ref,n.state,n.claim_token,n.claimed_until
          FROM backup_alert_delivery_attempts a JOIN background_notifications n USING(notification_id)
          WHERE a.notification_id=$1 AND a.claim_ref=$2 AND a.consumer_ref=$3 AND a.destination_ref=$4 AND a.sender_ref=$5
          AND n.kind='backup-health' AND n.scope_key='installation' FOR UPDATE OF n,a`,
        [input.notificationId,digestRef(input.claimToken),digestRef(binding.tokenId),binding.destinationRef,binding.senderRef]);
        const row=rows[0];if(!row)return false;
        const decision=settlementDecision(row.outcome,row.receipt_ref,row.state,row.claim_token===input.claimToken,
          row.claimed_until!==null&&row.claimed_until.getTime()<=now.getTime(),input);
        if(decision!=='apply')return decision==='duplicate';
        await db.query(`UPDATE backup_alert_delivery_attempts SET outcome=$2,receipt_ref=$3,updated_at=$4 WHERE claim_ref=$1`,
          [digestRef(input.claimToken),input.outcome,input.receiptRef??null,now]);
        const state=input.outcome==='delivered'?'delivered':input.outcome==='rejected'?'pending':'uncertain';
        await db.query(`UPDATE background_notifications SET state=CASE WHEN $2='pending' AND cancel_if_unsent THEN 'cancelled' ELSE $2 END,
          claimed_until=NULL,claim_token=CASE WHEN $2='uncertain' THEN claim_token ELSE NULL END,
          last_error=$3,available_at=$4,updated_at=$5,delivered_at=CASE WHEN $2='delivered' THEN $5::timestamptz(3) ELSE NULL END
          WHERE notification_id=$1`,[input.notificationId,state,input.outcome==='delivered'?null:input.outcome,new Date(now.getTime()+30000),now]);
        return true;
      });}catch(error){if((error as {code?:string}).code==='23505')return false;throw error;}
    }
  };
}
