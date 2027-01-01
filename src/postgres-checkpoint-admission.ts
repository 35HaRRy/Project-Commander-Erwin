import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { CheckpointCoordinatorBusy, type DatabaseAdmissionFence, type DatabaseAdmissionState } from './planned-downtime-checkpoint';

const validDatabase=/^[a-z][a-z0-9_]{0,62}$/;
const validInstallation=/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
interface Source {name:string;pool:Pool}
interface Session {name:string;pid:number;marker:string}
function identifier(name:string){
  if(!validDatabase.test(name))throw new Error('Invalid checkpoint database identity.');
  return '"'+name+'"';
}

/**
 * Actual server-side PostgreSQL admission fence, for a dedicated externally
 * managed installation supervisor, not an app/Temporal worker. All three
 * sources must be databases in the same PostgreSQL cluster as the independent
 * management database. Keep one private source reader session per database
 * alive (max:1, idleTimeoutMillis:0, nonblocking idle error handling). The
 * management connection needs explicitly provisioned authority to change
 * admission for ONLY the configured databases and inspect client sessions.
 *
 * ALLOW_CONNECTIONS false prevents new source sessions, including privileged
 * users. Existing connections are not killed: close/drain the declared
 * writers externally, then require precisely the three pre-pinned sessions.
 * The installation management plane must exclude other privileged operators
 * modifying admission during the maintenance lease. The fixed cluster-wide advisory lock
 * serializes cooperating supervisors even with different installation IDs; it is not an OS/service fence.
 */
export class PostgresCheckpointAdmission implements DatabaseAdmissionFence {
  private manager?:PoolClient;
  private sessions:Session[]=[];
  private readonly names:string[];
  constructor(private readonly options:{installationId:string;managementPool:Pool;sources:Source[]}){
    this.names=options.sources.map(source=>source.name).sort();
    if(!validInstallation.test(options.installationId)||this.names.length!==3||
      new Set(this.names).size!==3||this.names.some(name=>typeof name!=='string'||!validDatabase.test(name))||
      new Set(options.sources.map(source=>source.pool)).size!==3||
      options.sources.some(source=>source.pool===options.managementPool))throw new Error('Distinct source and independent management pool identities required.');
  }
  private current(){
    if(!this.manager)throw new Error('Exclusive checkpoint management session required.');
    return this.manager;
  }
  async withExclusive<T>(work:()=>Promise<T>):Promise<T>{
    if(this.manager)throw new Error('Checkpoint management session already held.');
    const client=await this.options.managementPool.connect();
    let locked=false,connectionFailure:Error|undefined;
    const onError=(error:Error)=>{connectionFailure=error;};
    client.on('error',onError);
    try{
      const identity=(await client.query<{name:string}>('SELECT current_database() AS name')).rows[0];
      if(!identity||this.names.includes(identity.name))throw new Error('Management database must be separate from checkpoint sources.');
      const lock=(await client.query<{acquired:boolean}>(
        "SELECT pg_try_advisory_lock(hashtext('pc-erwin-planned-downtime'),0) AS acquired")).rows[0];
      if(lock?.acquired!==true)throw new CheckpointCoordinatorBusy('Another checkpoint coordinator holds the installation lock.');
      locked=true;this.manager=client;
      return await work();
    }finally{
      this.manager=undefined;this.sessions=[];
      if(locked&&!connectionFailure){
        try{await client.query("SELECT pg_advisory_unlock(hashtext('pc-erwin-planned-downtime'),0)");}
        catch(error){connectionFailure=error instanceof Error?error:new Error('Checkpoint management unlock failed.');}
      }
      client.off('error',onError);
      client.release(connectionFailure);
    }
  }
  private async catalog():Promise<DatabaseAdmissionState[]>{
    const cluster=(await this.current().query<{id:string}>('SELECT system_identifier::text AS id FROM pg_control_system()')).rows[0]?.id;
    if(typeof cluster!=='string'||!/^\d{1,20}$/.test(cluster))throw new Error('Checkpoint management cluster identity unavailable.');
    const rows=(await this.current().query<{name:string;oid:string;allow_connections:boolean}>(
      'SELECT datname::text AS name,oid::text,datallowconn AS allow_connections FROM pg_database WHERE datname::text=ANY($1::text[]) ORDER BY datname',[this.names])).rows;
    if(rows.length!==3||rows.some((row,index)=>row.name!==this.names[index]||typeof row.allow_connections!=='boolean'||!Number.isSafeInteger(Number(row.oid))))throw new Error('Checkpoint source database catalog mismatch.');
    return rows.map(row=>({name:row.name,oid:Number(row.oid),clusterIdentifier:cluster,allowConnections:row.allow_connections}));
  }
  private validateOriginal(original:DatabaseAdmissionState[]){
    if(original.length!==3||new Set(original.map(row=>row.name)).size!==3||original.some(row=>!this.names.includes(row.name)||!Number.isSafeInteger(row.oid)||row.oid<=0||typeof row.clusterIdentifier!=='string'||!/^\d{1,20}$/.test(row.clusterIdentifier)||row.allowConnections!==true))throw new Error('Invalid original checkpoint admission inventory.');
  }
  private async currentOriginal(original:DatabaseAdmissionState[]){
    this.validateOriginal(original);
    const actual=await this.catalog();
    if(actual.some(row=>!original.some(previous=>previous.name===row.name&&previous.oid===row.oid&&previous.clusterIdentifier===row.clusterIdentifier)))throw new Error('Checkpoint database identity changed; do not modify replacement databases.');
    return actual;
  }
  private async clients(){
    return (await this.current().query<{name:string;pid:number;marker:string}>(`
      SELECT datname::text AS name,pid,application_name AS marker FROM pg_stat_activity
      WHERE datname::text=ANY($1::text[]) AND backend_type='client backend'`,[this.names])).rows;
  }
  async prepare():Promise<DatabaseAdmissionState[]>{
    const original=await this.catalog();
    if(original.some(row=>!row.allowConnections))throw new Error('Source admissions are already closed; recover existing operation before capture.');
    const token='erwin-checkpoint-'+randomUUID().replaceAll('-','');
    this.sessions=[];
    for(const source of this.options.sources){
      const client=await source.pool.connect();
      let failed:Error|undefined;
      try{
        const marker=token+'-'+this.sessions.length;
        await client.query("SELECT set_config('application_name',$1,false)",[marker]);
        // Defense in depth; deployment must also provision SELECT-only roles.
        await client.query("SET default_transaction_read_only = on");
        const identity=(await client.query<{name:string;pid:number}>('SELECT current_database() AS name,pg_backend_pid() AS pid')).rows[0];
        if(identity?.name!==source.name||!Number.isSafeInteger(identity.pid))throw new Error('Checkpoint reader session identity mismatch.');
        this.sessions.push({name:source.name,pid:identity.pid,marker});
      }catch(error){failed=error instanceof Error?error:new Error('Checkpoint reader preparation failed.');throw error;}
      finally{client.release(failed);}
    }
    const clients=await this.clients();
    if(this.sessions.some(expected=>!clients.some(actual=>actual.name===expected.name&&actual.pid===expected.pid&&actual.marker===expected.marker)))throw new Error('Checkpoint reader sessions are not pinned to the management cluster.');
    return original;
  }
  private async alterAdmissions(rows:DatabaseAdmissionState[],allowed:boolean){
    const client=this.current();
    // All three flags are transactional; no half-pair admission transition.
    await client.query('BEGIN');
    try{
      for(const row of rows){
        // Recheck catalog identity inside the transaction. External privileged
        // operations must be excluded by the installation management lease.
        const identity=(await client.query<{oid:string}>('SELECT oid::text FROM pg_database WHERE datname=$1',[row.name])).rows[0];
        if(Number(identity?.oid)!==row.oid)throw new Error('Checkpoint database identity changed.');
        if(row.allowConnections!==allowed)await client.query(`ALTER DATABASE ${identifier(row.name)} WITH ALLOW_CONNECTIONS ${allowed?'true':'false'}`);
      }
      await client.query('COMMIT');
    }catch(error){await client.query('ROLLBACK').catch(()=>undefined);throw error;}
  }
  async closeAdmissions(original:DatabaseAdmissionState[]){
    const current=await this.currentOriginal(original);
    if(this.sessions.length!==3||current.some(row=>!row.allowConnections))throw new Error('Source admission baseline changed before fence.');
    await this.alterAdmissions(current,false);
    await this.assertClosed(original);
  }
  async assertClosed(original:DatabaseAdmissionState[]){
    const actual=await this.currentOriginal(original);
    if(actual.some(row=>row.allowConnections)||this.sessions.length!==3)throw new Error('Checkpoint source admission fence lost.');
    const clients=await this.clients();
    if(clients.length!==3||this.sessions.some(expected=>!clients.some(client=>client.name===expected.name&&client.pid===expected.pid&&client.marker===expected.marker)))
      throw new Error('Unexpected writer or lost pinned checkpoint session.');
    const prepared=(await this.current().query<{count:string}>(
      'SELECT count(*)::text AS count FROM pg_prepared_xacts WHERE database::text=ANY($1::text[])',[this.names])).rows[0];
    if(prepared?.count!=='0')throw new Error('Unresolved prepared transaction prevents checkpoint.');
  }
  async restoreAdmissions(original:DatabaseAdmissionState[]){
    // Recover from partial, failed or uncertain COMMIT without connecting to
    // the blocked databases. OIDs ensure a replacement DB is never modified.
    const current=await this.currentOriginal(original);
    await this.alterAdmissions(current,true);
    if((await this.currentOriginal(original)).some(row=>!row.allowConnections))throw new Error('Checkpoint source admissions were not restored.');
  }
}
