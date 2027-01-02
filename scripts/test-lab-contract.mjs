// Reviewed offline readiness profile. No external integrations or user-supplied commands.
import { randomUUID } from 'node:crypto';
import { mkdirSync, lstatSync, realpathSync, writeFileSync, linkSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';

const keys = (input, expected) => input !== null && typeof input === 'object' && !Array.isArray(input)
  && Object.keys(input).length === expected.length && expected.every(k => Object.hasOwn(input, k));
const match = (value, pattern) => typeof value === 'string' && pattern.test(value);
const id = /^[a-z0-9][a-z0-9-]{0,31}$/;
const host = /^[a-z0-9][a-z0-9.-]{0,62}$/;
const sha = /^[a-f0-9]{40}$/;
const imageId = /^sha256:[a-f0-9]{64}$/;
const positive = n => Number.isSafeInteger(n) && n > 0;
export const PROFILE = 'backup-alert-readiness-v1';
const requestKeys = ['schemaVersion','profile','runId','environmentId','hostname','uid','commit','projectKey','issue','pr','images'];
export function validateRequest(input) {
  if (!keys(input, requestKeys) || input.schemaVersion !== 1 || input.profile !== PROFILE
    || !match(input.runId,id) || !match(input.environmentId,id) || !match(input.hostname,host)
    || !positive(input.uid) || input.uid > 4294967294 || !match(input.commit,sha)
    || !match(input.projectKey,/^[A-Z][A-Z0-9_]{0,39}$/) || !positive(input.issue) || !positive(input.pr)
    || !keys(input.images,['erwin','postgres','temporal','n8n']) || !Object.values(input.images).every(v=>match(v,imageId))) {
    throw new Error('invalid test lab request');
  }
  return structuredClone(input);
}
const service = (image, extra) => ({image, pull_policy:'never', restart:'no', ...extra});
const health = (test, retries=40) => ({test,interval:'3s',timeout:'5s',retries});
export function offlineProfile(input) {
  const {images}=validateRequest(input);
  // The runtime image already includes the source revision's migrations. No build,
  // host bind, external network, exposed port, or operator credential is accepted.
  return {
    services: {
      postgres: service(images.postgres,{environment:{POSTGRES_USER:'erwin', POSTGRES_PASSWORD:'fixture-postgres', POSTGRES_DB:'erwin'},volumes:['postgres-data:/var/lib/postgresql'],healthcheck:health(['CMD','pg_isready','-h','127.0.0.1','-U','erwin','-d','erwin'])}),
      migrate: service(images.erwin,{command:['node','dist/migrate.js'],environment:{MIGRATION_DATABASE_URL:'postgresql://erwin:fixture-postgres@postgres:5432/erwin',MIGRATIONS_DIRECTORY:'/app/db',EVENT_WRITER_PASSWORD:'fixture-event-writer',EVENT_READER_PASSWORD:'fixture-event-reader',CONTROL_WRITER_PASSWORD:'fixture-control-writer',MAINTENANCE_WRITER_PASSWORD:'fixture-maintenance-writer',MAINTENANCE_READER_PASSWORD:'fixture-maintenance-reader'},depends_on:{postgres:{condition:'service_healthy'}}}),
      temporal: service(images.temporal,{environment:{DB:'postgres12',DB_PORT:'5432',POSTGRES_USER:'erwin',POSTGRES_PWD:'fixture-postgres',POSTGRES_SEEDS:'postgres'},depends_on:{postgres:{condition:'service_healthy'}},healthcheck:health(['CMD','temporal','operator','namespace','describe','--namespace','default','--address','temporal:7233'])}),
      'maintenance-api':service(images.erwin,{command:['node','dist/maintenance-api.js'],environment:{TEMPORAL_ADDRESS:'temporal:7233',MAINTENANCE_DATABASE_HOST:'postgres',MAINTENANCE_DATABASE_NAME:'erwin',MAINTENANCE_WRITER_PASSWORD:'fixture-maintenance-writer',MAINTENANCE_BACKUP_ROOT:'/backups',MAINTENANCE_API_TOKEN:'fixture-maintenance-token'},depends_on:{migrate:{condition:'service_completed_successfully'},temporal:{condition:'service_healthy'}},healthcheck:health(['CMD','node','-e',"fetch('http://127.0.0.1:3001/maintenance/health/ready',{headers:{authorization:'Bearer '+process.env.MAINTENANCE_API_TOKEN}}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"])}),
      n8n:service(images.n8n,{environment:{N8N_DIAGNOSTICS_ENABLED:'false',N8N_VERSION_NOTIFICATIONS_ENABLED:'false',N8N_TEMPLATES_ENABLED:'false',N8N_SECURE_COOKIE:'true'},volumes:['n8n-data:/home/node/.n8n'],healthcheck:health(['CMD','node','-e',"fetch('http://127.0.0.1:5678/healthz/readiness').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"])}),
    },
    volumes:{'postgres-data':{},'n8n-data':{}},
    networks:{default:{internal:true}},
  };
}
export function claimRun(root, input) {
  const request=validateRequest(input);
  const path=resolve(root);
  if (!lstatSync(path).isDirectory() || realpathSync(path)!==path) throw new Error('invalid evidence root');
  const claim=join(path,request.runId);
  try { mkdirSync(claim,{mode:0o700}); } catch(e) { if(e?.code==='EEXIST') throw new Error('test lab run already claimed'); throw e; }
  return claim;
}
const reasons=new Set(['runtime-unavailable','identity-mismatch','source-mismatch','resources-unavailable','image-mismatch','prior-project','profile-unavailable','start-failed','readiness-failed','cleanup-failed','interrupted','readiness-verified']);
const results=new Set(['blocked','failed','passed']);
const cleanupStates=new Set(['not-started','stopped','failed']);
export function writeEvidence(claim,input,outcome) {
  const request=validateRequest(input);
  if (!keys(outcome,['result','reason','cleanup','elapsedMs']) || !results.has(outcome.result) || !reasons.has(outcome.reason)
    || !cleanupStates.has(outcome.cleanup) || !Number.isSafeInteger(outcome.elapsedMs) || outcome.elapsedMs<0
    || (outcome.result==='passed' && (outcome.reason!=='readiness-verified' || outcome.cleanup!=='stopped'))
    || (outcome.cleanup==='failed' && outcome.result!=='failed')) throw new Error('invalid evidence');
  if (realpathSync(claim)!==resolve(claim) || !lstatSync(claim).isDirectory()) throw new Error('invalid evidence claim');
  const record={schemaVersion:1,profile:request.profile,runId:request.runId,environmentId:request.environmentId,commit:request.commit,
    projectKey:request.projectKey,issue:request.issue,pr:request.pr,images:request.images,
    model:'not-recorded',externalDelivery:'not-tested',...outcome,recordedAt:new Date().toISOString()};
  const tmp=join(claim,`.evidence-${randomUUID()}.json`);
  writeFileSync(tmp,JSON.stringify(record,null,2)+'\n',{flag:'wx',mode:0o600,flush:true});
  try { linkSync(tmp,join(claim,'evidence.json')); } catch(e) { if(e?.code==='EEXIST') throw new Error('evidence already recorded'); throw e; }
  finally { unlinkSync(tmp); }
  return record;
}
