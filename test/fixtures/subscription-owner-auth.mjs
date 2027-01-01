// Local Compose fixture only; never used by application code.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
export const fixtureOwnerId='subscription-test-fixture-owner';
export const fixtureOwnerEmail='subscription-test-fixture-owner@example.test';
const cache=new Map();
export function subscriptionOwnerHeaders(extra={},ownerId=fixtureOwnerId) {
  if(!/^subscription-test-fixture-[a-z0-9-]+$/.test(ownerId))throw new Error('synthetic fixture identity required');
  if(!cache.has(ownerId)){
    const sessionId=randomUUID(),token=randomBytes(32).toString('base64url'),csrf=randomBytes(24).toString('base64url');
    const hash=createHash('sha256').update(token).digest('hex');
    execFileSync('docker',['compose','exec','-T','postgres','psql','-U','erwin','-d','erwin','-v','ON_ERROR_STOP=1'],{input:`INSERT INTO auth_users(user_id,email,display_name,global_role) VALUES ('${ownerId}','${ownerId}@example.test','Synthetic subscription owner','owner') ON CONFLICT (user_id) DO NOTHING;
      INSERT INTO auth_sessions(session_id,token_hash,csrf_token,user_id,provider,expires_at) VALUES ('${sessionId}','${hash}','${csrf}','${ownerId}','github',clock_timestamp()+interval '12 hours');`,stdio:['pipe','ignore','pipe']});
    cache.set(ownerId,{cookie:`erwin_session=${token}`,origin:new URL(process.env.PC_ERWIN_TEST_API_URL??process.env.SIMULATION_URL??'http://127.0.0.1:3000').origin,'x-csrf-token':csrf});
  }
  return {...cache.get(ownerId),...extra};
}
