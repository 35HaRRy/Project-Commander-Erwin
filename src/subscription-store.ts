import { normalizeSubscriptionGrant, type SubscriptionGrantMode } from './subscription-grants.js';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { AgentConnectionInput, AgentProvider } from './acp-validation.js';

type ValidationConnection = Awaited<ReturnType<typeof import('./acp-validation.js').validateAgentConnections>>['connections'][number];

export type SubscriptionConnectionState = 'available' | 'unavailable' | 'disconnected';
export type SubscriptionValidationStatus = 'available' | 'unavailable';

export interface SubscriptionConnectionInput {
  provider: AgentProvider;
  accountAlias: string;
  command?: string;
  args?: string[];
  workspace?: string;
  configHome?: string;
  billing: AgentConnectionInput['billing'];
}

interface StoredConnectionConfig {
  command?: string;
  args?: string[];
  workspace?: string;
  configHome?: string;
}

interface AccountRow {
  account_id: string;
  owner_user_id: string | null;
  project_access_mode: SubscriptionGrantMode;
  project_access_keys: string[];
  provider: AgentProvider;
  account_alias: string;
  connection_state: SubscriptionConnectionState;
  connection_revision: string;
  validation_status: SubscriptionValidationStatus;
  billing: AgentConnectionInput['billing'];
  connection_config: StoredConnectionConfig;
  capabilities: ValidationConnection['capabilities'];
  validation_sample: ValidationConnection['sample'];
  unavailable_reasons: ValidationConnection['unavailableReasons'];
  validation_id: string | null;
  validated_at: Date | null;
  connected_at: Date;
  disconnected_at: Date | null;
  disconnect_actor: string | null;
  disconnect_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

interface ReferenceRow {
  jira_key: string;
  run: number;
  role: string;
  pinned_at: Date;
}

export interface SubscriptionRunReference {
  jiraKey: string;
  run: number;
  role: string;
  pinnedAt: string;
}

export interface PublicSubscriptionAccount {
  accountId: string;
  projectAccess: { mode: SubscriptionGrantMode; projectKeys:string[]; revision:string };
  provider: AgentProvider;
  accountAlias: string;
  connectionState: SubscriptionConnectionState;
  billing: AgentConnectionInput['billing'];
  capabilities: ValidationConnection['capabilities'];
  validation: {
    validationId: string | null;
    status: SubscriptionValidationStatus;
    validatedAt: string | null;
    unavailableReasons: ValidationConnection['unavailableReasons'];
    sample: ValidationConnection['sample'];
  };
  connectedAt: string;
  disconnectedAt: string | null;
  disconnectActor: string | null;
  disconnectReason: string | null;
  createdAt: string;
  updatedAt: string;
  runReferences: SubscriptionRunReference[];
}

export class SubscriptionAccountError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly code: string,
  ) {
    super(message);
  }
}

type Queryable = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

async function transactClient<T>(client:PoolClient,work:(client:PoolClient)=>Promise<T>):Promise<T>{
  try {
    await client.query('BEGIN');
    const result=await work(client);
    await client.query('COMMIT');
    return result;
  }catch(error){await client.query('ROLLBACK').catch(()=>undefined);throw error;}
}
async function transact<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client=await pool.connect();
  try{return await transactClient(client,work);}finally{client.release();}
}

function reference(row: ReferenceRow): SubscriptionRunReference {
  return {
    jiraKey: row.jira_key,
    run: row.run,
    role: row.role,
    pinnedAt: row.pinned_at.toISOString(),
  };
}

function publicAccount(row: AccountRow, references: SubscriptionRunReference[]): PublicSubscriptionAccount {
  return {
    accountId: row.account_id,
    projectAccess: {mode:row.project_access_mode,projectKeys:row.project_access_keys,revision:row.connection_revision},
    provider: row.provider,
    accountAlias: row.account_alias,
    connectionState: row.connection_state,
    billing: row.billing,
    capabilities: row.capabilities,
    validation: {
      validationId: row.validation_id,
      status: row.validation_status,
      validatedAt: row.validated_at?.toISOString() ?? null,
      unavailableReasons: row.unavailable_reasons,
      sample: row.validation_sample,
    },
    connectedAt: row.connected_at.toISOString(),
    disconnectedAt: row.disconnected_at?.toISOString() ?? null,
    disconnectActor: row.disconnect_actor,
    disconnectReason: row.disconnect_reason,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    runReferences: references,
  };
}

function validationEvidence(result: ValidationConnection): Record<string, unknown> {
  const report: Record<string, unknown> = { ...result };
  delete report.log;
  return report;
}

function validationInput(accountId: string, row: AccountRow): AgentConnectionInput {
  return {
    id: accountId,
    provider: row.provider,
    accountAlias: row.account_alias,
    ...row.connection_config,
    billing: row.billing,
  };
}

function storedConfig(input: SubscriptionConnectionInput | AgentConnectionInput): StoredConnectionConfig {
  return {
    ...(input.command !== undefined && { command: input.command }),
    ...(input.args !== undefined && { args: input.args }),
    ...(input.workspace !== undefined && { workspace: input.workspace }),
    ...(input.configHome !== undefined && { configHome: input.configHome }),
  };
}

async function referencesFor(db: Queryable, accountId: string): Promise<SubscriptionRunReference[]> {
  const { rows } = await db.query<ReferenceRow>(
    `SELECT jira_key, run, role, pinned_at
     FROM (SELECT jira_key,run,role,pinned_at,account_id FROM run_subscription_account_references
      UNION ALL SELECT jira_key,run,role,bound_at AS pinned_at,account_id FROM run_provider_fallback_bindings) refs
     WHERE account_id = $1
     ORDER BY jira_key, run, role`,
    [accountId],
  );
  return rows.map(reference);
}

async function readRow(db: Queryable, accountId: string): Promise<AccountRow | null> {
  const { rows } = await db.query<AccountRow>(
    'SELECT * FROM subscription_accounts WHERE account_id = $1',
    [accountId],
  );
  return rows[0] ?? null;
}

async function insertValidation(
  db: Queryable,
  accountId: string,
  result: ValidationConnection,
): Promise<void> {
  if (!result.validationId) throw new Error('Validation result is missing its validation id');
  await db.query(
    `INSERT INTO subscription_account_validations (validation_id, account_id, status, report, validated_at)
     VALUES ($1, $2, $3, $4::jsonb, $5)`,
    [result.validationId, accountId, result.status, JSON.stringify(validationEvidence(result)), result.validatedAt],
  );
}

export interface SubscriptionAuditInput {
  action:
    | 'subscription-connect'
    | 'subscription-sign-in'
    | 'subscription-sign-out'
    | 'subscription-disconnect'
    | 'subscription-remove';
  actor: string;
  detail?: Record<string, unknown>;
}

async function insertAudit(db: Queryable, audit: SubscriptionAuditInput): Promise<void> {
  await db.query(
    `INSERT INTO control_actions (action_id, action, actor, detail)
     VALUES ($1, $2, $3, $4::jsonb)`,
    [randomUUID(), audit.action, audit.actor, JSON.stringify(audit.detail ?? {})],
  );
}

function normalizedBilling(billing: AgentConnectionInput['billing']): AgentConnectionInput['billing'] {
  return {
    ...billing,
    paidApiOptIn: billing.choice === 'paid-api' ? billing.paidApiOptIn === true : false,
  };
}

export function connectionInputForValidation(
  accountId: string,
  input: SubscriptionConnectionInput,
): AgentConnectionInput {
  return {
    id: accountId,
    provider: input.provider,
    accountAlias: input.accountAlias,
    ...(input.command !== undefined && { command: input.command }),
    ...(input.args !== undefined && { args: input.args }),
    ...(input.workspace !== undefined && { workspace: input.workspace }),
    ...(input.configHome !== undefined && { configHome: input.configHome }),
    billing: input.billing,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '23505';
}

export function pgSubscriptionStore(pool: Pool) {
  return {
    async accountIdFor(provider: AgentProvider, accountAlias: string, ownerUserId:string,db:Queryable=pool): Promise<string> {
      const {rows:owners}=await db.query<{has_membership:boolean}>(`SELECT (u.global_role IS NOT NULL OR EXISTS (SELECT 1 FROM auth_project_roles r WHERE r.user_id=u.user_id)) AS has_membership FROM auth_users u WHERE u.user_id=$1 AND u.status='active'`,[ownerUserId]);
      if(!owners[0])throw new SubscriptionAccountError('Active verified owner required',403,'account-owner-required');
      const { rows } = await db.query<{ account_id: string; owner_user_id:string|null }>(
        'SELECT account_id,owner_user_id FROM subscription_accounts WHERE provider = $1 AND account_alias = $2',
        [provider, accountAlias],
      );
      // A role-less owner may reconnect their own alias, but receives the identical denial for
      // unknown or other people's aliases. Do not turn self-service into alias discovery.
      if(!owners[0].has_membership&&rows[0]?.owner_user_id!==ownerUserId)throw new SubscriptionAccountError('New account connections require current Project or global membership',403,'account-membership-required');
      if(rows[0] && rows[0].owner_user_id!==ownerUserId) throw new SubscriptionAccountError('Account alias unavailable',409,'account-alias-unavailable');
      return rows[0]?.account_id ?? randomUUID();
    },

    async connectionRevision(accountId: string,db:Queryable=pool): Promise<string | null> {
      const { rows } = await db.query<{ connection_revision: string }>(
        'SELECT connection_revision FROM subscription_accounts WHERE account_id = $1',
        [accountId],
      );
      return rows[0]?.connection_revision ?? null;
    },

    // A short session lock spans two transactions: quarantine must commit before any potentially failing
    // allocation, and concurrent onboarding must not interleave these stages. No provider validation under lock.
    async withConnectionAllocation<T>(inventory:(client:PoolClient)=>Promise<boolean>,work:(client:PoolClient)=>Promise<T>):Promise<T>{
      const client=await pool.connect();let locked=false;let discard=false;
      try{
        try{
          const {rows}=await client.query<{locked:boolean}>("SELECT pg_try_advisory_lock(hashtext('subscription-credential-allocation')) AS locked");
          locked=rows[0]?.locked===true;
        }catch(error){discard=true;throw error;}
        if(!locked)throw new SubscriptionAccountError('Another account connection is in progress. Try again after it finishes.',409,'connection-allocation-busy');
        const resolved=await transactClient(client,inventory);
        if(!resolved)throw new SubscriptionAccountError('Legacy credential inventory must be resolved by an authorized host operator before connecting accounts. Do not reuse or copy legacy credentials.',409,'legacy-credential-inventory-required');
        return await transactClient(client,work);
      }finally{
        if(locked){try{const {rows}=await client.query<{unlocked:boolean}>("SELECT pg_advisory_unlock(hashtext('subscription-credential-allocation')) AS unlocked");if(rows[0]?.unlocked!==true)discard=true;}catch{discard=true;}}
        client.release(discard);
      }
    },
    async legacyCredentialHomes(db:Queryable):Promise<(string|null)[]>{
      const {rows}=await db.query<{credential_home:string|null}>(`SELECT connection_config->>'configHome' AS credential_home FROM subscription_accounts WHERE owner_user_id IS NULL
        UNION SELECT credential_home FROM subscription_credential_allocations WHERE owner_user_id IS NULL AND provider IS NULL AND account_alias IS NULL`);
      return rows.map(row=>row.credential_home);
    },
    async quarantineLegacyCredentialHome(canonical:string,db:Queryable):Promise<void>{
      await db.query('INSERT INTO subscription_legacy_credential_reservations(credential_home) VALUES($1) ON CONFLICT DO NOTHING',[canonical]);
    },
    async configHomeInUse(provider:AgentProvider,accountAlias:string,configHome:string,ownerUserId:string,db:Queryable):Promise<boolean>{
      const {rows}=await db.query<{exists:boolean}>(`SELECT EXISTS(
        SELECT 1 FROM subscription_accounts a
          WHERE (a.provider<>$1 OR a.account_alias<>$2)
          AND (a.connection_config->>'configHome'=$3 OR starts_with(a.connection_config->>'configHome',$3||'/') OR starts_with($3,(a.connection_config->>'configHome')||'/'))
        UNION ALL SELECT 1 FROM subscription_credential_allocations a
          WHERE (a.credential_home=$3 OR starts_with(a.credential_home,$3||'/') OR starts_with($3,a.credential_home||'/'))
            AND (a.credential_home<>$3 OR a.owner_user_id IS DISTINCT FROM $4 OR a.provider IS DISTINCT FROM $1 OR a.account_alias IS DISTINCT FROM $2)
        UNION ALL SELECT 1 FROM subscription_legacy_credential_reservations a
          WHERE a.credential_home=$3 OR starts_with(a.credential_home,$3||'/') OR starts_with($3,a.credential_home||'/')
      ) AS exists`,[provider,accountAlias,configHome,ownerUserId]);
      return rows[0]?.exists===true;
    },
    async reserveConfigHome(configHome:string,ownerUserId:string,provider:AgentProvider,accountAlias:string,db:Queryable):Promise<void>{
      await db.query('INSERT INTO subscription_credential_allocations(credential_home,owner_user_id,provider,account_alias) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[configHome,ownerUserId,provider,accountAlias]);
    },

    async upsertValidation(
      accountId: string,
      input: SubscriptionConnectionInput,
      result: ValidationConnection,
      actor: string,
      priorRevision: string | null,
      ownerUserId:string,
    ): Promise<PublicSubscriptionAccount> {
      try {
        return await transact(pool,async client=>{
        if(priorRevision!==null && !(await client.query('SELECT account_id FROM subscription_accounts WHERE account_id=$1 AND owner_user_id=$2 FOR UPDATE',[accountId,ownerUserId])).rows.length) throw new SubscriptionAccountError('Account no longer exists',409,'account-alias-unavailable');
        const config = storedConfig(input);
        const { rows } = await client.query<AccountRow>(
          `INSERT INTO subscription_accounts (
             account_id, provider, account_alias, connection_state, validation_status,
             billing, connection_config, capabilities, validation_sample, unavailable_reasons,
             validation_id, validated_at,owner_user_id
           ) VALUES ($1, $2, $3, $4, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11,$13)
           ON CONFLICT (provider, account_alias) DO UPDATE SET
             connection_state = CASE
               WHEN subscription_accounts.connection_state = 'disconnected'
                 AND subscription_accounts.connection_revision IS DISTINCT FROM $12::uuid
               THEN subscription_accounts.connection_state
               ELSE EXCLUDED.connection_state
             END,
             validation_status = EXCLUDED.validation_status,
             project_access_mode = CASE WHEN subscription_accounts.billing IS DISTINCT FROM EXCLUDED.billing OR subscription_accounts.connection_config IS DISTINCT FROM EXCLUDED.connection_config THEN 'selected-projects' ELSE subscription_accounts.project_access_mode END,
             project_access_keys = CASE WHEN subscription_accounts.billing IS DISTINCT FROM EXCLUDED.billing OR subscription_accounts.connection_config IS DISTINCT FROM EXCLUDED.connection_config THEN '{}'::text[] ELSE subscription_accounts.project_access_keys END,
             billing = EXCLUDED.billing,
             connection_config = EXCLUDED.connection_config,
             capabilities = EXCLUDED.capabilities,
             validation_sample = EXCLUDED.validation_sample,
             unavailable_reasons = EXCLUDED.unavailable_reasons,
             validation_id = EXCLUDED.validation_id,
             validated_at = EXCLUDED.validated_at,
             connected_at = CASE
               WHEN subscription_accounts.connection_state = 'disconnected'
                 AND subscription_accounts.connection_revision IS DISTINCT FROM $12::uuid
               THEN subscription_accounts.connected_at
               ELSE clock_timestamp()
             END,
             disconnected_at = CASE
               WHEN subscription_accounts.connection_state = 'disconnected'
                 AND subscription_accounts.connection_revision IS DISTINCT FROM $12::uuid
               THEN subscription_accounts.disconnected_at
               ELSE NULL
             END,
             disconnect_actor = CASE
               WHEN subscription_accounts.connection_state = 'disconnected'
                 AND subscription_accounts.connection_revision IS DISTINCT FROM $12::uuid
               THEN subscription_accounts.disconnect_actor
               ELSE NULL
             END,
             disconnect_reason = CASE
               WHEN subscription_accounts.connection_state = 'disconnected'
                 AND subscription_accounts.connection_revision IS DISTINCT FROM $12::uuid
               THEN subscription_accounts.disconnect_reason
               ELSE NULL
             END,
             connection_revision = gen_random_uuid(),
             updated_at = clock_timestamp()
           WHERE subscription_accounts.owner_user_id=$13 AND subscription_accounts.account_id=$1
           RETURNING *`,
          [
            accountId,
            input.provider,
            input.accountAlias,
            result.status,
            JSON.stringify(normalizedBilling(input.billing)),
            JSON.stringify(config),
            JSON.stringify(result.capabilities),
            JSON.stringify(result.sample),
            JSON.stringify(result.unavailableReasons),
            result.validationId,
            result.validatedAt,
            priorRevision,ownerUserId,
          ],
        );
        const row = rows[0];
        if (!row) throw new SubscriptionAccountError('Account alias unavailable',409,'account-alias-unavailable');
        await insertValidation(client, row.account_id, result);
        await insertAudit(client, {
          action: 'subscription-connect',
          actor,
          detail: {
            accountId: row.account_id,
            provider: input.provider,
            accountAlias: input.accountAlias,
            billingChoice: input.billing.choice,
            paidApiOptIn: input.billing.choice === 'paid-api' ? input.billing.paidApiOptIn === true : false,
          },
        });
        return publicAccount(row, await referencesFor(client, row.account_id));
        });
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new SubscriptionAccountError(
            'Credential directory is already reserved; choose a new isolated canonical directory.',
            409,
            'credential-store-not-isolated',
          );
        }
        throw error;
      }
    },

    async owns(accountId:string,ownerUserId:string):Promise<boolean>{
      const {rows}=await pool.query(`SELECT 1 FROM subscription_accounts a JOIN auth_users u ON u.user_id=a.owner_user_id WHERE a.account_id=$1 AND u.user_id=$2 AND u.status='active'`,[accountId,ownerUserId]);
      return rows.length===1;
    },
    async readForValidation(accountId: string, ownerUserId:string): Promise<AgentConnectionInput | null> {
      const row = await readRow(pool, accountId);
      return row?.owner_user_id===ownerUserId ? validationInput(accountId, row) : null;
    },

    async connectionState(accountId: string): Promise<SubscriptionConnectionState | null> {
      const row = await readRow(pool, accountId);
      return row?.connection_state ?? null;
    },

    async recordValidation(
      accountId: string,
      result: ValidationConnection,
      expectedInput: AgentConnectionInput,
      audit?: SubscriptionAuditInput,
    ): Promise<PublicSubscriptionAccount> {
      return transact(pool, async (client) => {
        const current = await readRow(client, accountId);
        if (!current) throw new SubscriptionAccountError('Subscription account not found', 404, 'not-found');
        const { rows } = await client.query<AccountRow>(
          `UPDATE subscription_accounts SET
             connection_state = CASE WHEN connection_state = 'disconnected' THEN connection_state ELSE $2 END,
             validation_status = $2,
             capabilities = $3::jsonb,
             validation_sample = $4::jsonb,
             unavailable_reasons = $5::jsonb,
             validation_id = $6,
             validated_at = $7,
             updated_at = clock_timestamp()
           WHERE account_id = $1
             AND connection_config = $8::jsonb
             AND billing = $9::jsonb
           RETURNING *`,
          [
            accountId,
            result.status,
            JSON.stringify(result.capabilities),
            JSON.stringify(result.sample),
            JSON.stringify(result.unavailableReasons),
            result.validationId,
            result.validatedAt,
            JSON.stringify(storedConfig(expectedInput)),
            JSON.stringify(normalizedBilling(expectedInput.billing)),
          ],
        );
        const row = rows[0] ?? current;
        await insertValidation(client, accountId, result);
        if (audit) await insertAudit(client, audit);
        return publicAccount(row, await referencesFor(client, accountId));
      });
    },

    async list(includeDisconnected: boolean,ownerUserId:string): Promise<PublicSubscriptionAccount[]> {
      const { rows } = await pool.query<AccountRow>(
        `SELECT * FROM subscription_accounts
         WHERE owner_user_id=$1 ${includeDisconnected ? '' : "AND connection_state <> 'disconnected'"}
         ORDER BY provider, account_alias`,[ownerUserId]
      );
      return Promise.all(rows.map(async (row) => publicAccount(row, await referencesFor(pool, row.account_id))));
    },

    async consumption(accountId:string,ownerUserId:string) {
      const {rows}=await pool.query(`SELECT count(m.call_id)::text AS "recordedCalls",count(m.call_id) FILTER(WHERE m.finished_at IS NULL)::text AS "unfinishedCalls",
          COALESCE(sum(m.input_tokens),0)::text AS "reportedInputTokens",COALESCE(sum(m.output_tokens),0)::text AS "reportedOutputTokens",
          COALESCE(sum(m.cost_micros),0)::text AS "recordedCostMicros",count(m.call_id) FILTER(WHERE m.input_tokens IS NULL OR m.output_tokens IS NULL)::text AS "callsMissingUsage"
        FROM subscription_accounts a LEFT JOIN provider_capacity_steps c ON c.native_account_id=a.account_id
        LEFT JOIN model_call_costs m ON m.call_id=c.native_call_id WHERE a.account_id=$1 AND a.owner_user_id=$2 GROUP BY a.account_id`,[accountId,ownerUserId]);
      return rows[0]??null;
    },
    async projectPriority(projectKey:string){
      const {rows}=await pool.query<{ordered_accounts:string[];revision:string}>('SELECT ordered_accounts,revision FROM project_subscription_priority WHERE project_key=$1',[projectKey]);
      return {accountIds:rows[0]?.ordered_accounts??[],revision:rows[0]?.revision??null};
    },
    async changeProjectPriority(projectKey:string,accountIds:string[],expectedRevision:string|null,actor:string){
      if(new Set(accountIds).size!==accountIds.length)return null;
      return transact(pool,async client=>{
        await client.query("SELECT pg_advisory_xact_lock(hashtext('subscription-project-priority'),hashtext($1))",[projectKey]);
        const {rows:current}=await client.query<{revision:string}>('SELECT revision FROM project_subscription_priority WHERE project_key=$1',[projectKey]);
        if((current[0]?.revision??null)!==expectedRevision)return null;
        const {rows}=await client.query<{allowed:boolean}>(`SELECT NOT EXISTS(SELECT 1 FROM unnest($1::uuid[]) ids(account_id) WHERE NOT subscription_project_authorized(ids.account_id,$2)) AS allowed`,[accountIds,projectKey]);
        if(rows[0]?.allowed!==true)return null;
        const {rows:updated}=await client.query<{ordered_accounts:string[];revision:string}>(`INSERT INTO project_subscription_priority(project_key,ordered_accounts) VALUES($1,$2)
          ON CONFLICT(project_key) DO UPDATE SET ordered_accounts=excluded.ordered_accounts,revision=gen_random_uuid(),updated_at=clock_timestamp() RETURNING ordered_accounts,revision`,[projectKey,accountIds]);
        await client.query(`INSERT INTO auth_audit_events(actor,action,target_type,target_id,detail) VALUES($1,'subscription-priority','project',$2,$3::jsonb)`,[actor,projectKey,JSON.stringify({accountIds})]);
        return {accountIds:updated[0].ordered_accounts,revision:updated[0].revision};
      });
    },
    async projectStatus(projectKey:string) {
      const {rows}=await pool.query(`SELECT account_id AS "accountId",provider,connection_state AS "connectionState",validation_status AS "validationStatus"
        FROM subscription_accounts WHERE subscription_project_granted(account_id,$1) ORDER BY provider,account_id`,[projectKey]);
      return rows;
    },
    async changeGrant(accountId:string,ownerUserId:string,actor:string,mode:unknown,keys:unknown,expectedRevision:string) {
      const grant=normalizeSubscriptionGrant(mode,keys);
      return transact(pool,async client=>{
        const {rows}=await client.query<AccountRow>(`UPDATE subscription_accounts a SET project_access_mode=$3,project_access_keys=$4,connection_revision=gen_random_uuid(),updated_at=clock_timestamp()
        WHERE a.account_id=$1 AND a.owner_user_id=$2 AND a.connection_revision=$5::uuid AND a.connection_state<>'disconnected'
          AND EXISTS (SELECT 1 FROM auth_users u WHERE u.user_id=$2 AND u.status='active' AND (u.global_role IS NOT NULL OR NOT EXISTS (SELECT 1 FROM unnest($4::text[]) p(key) WHERE NOT EXISTS (SELECT 1 FROM auth_project_roles r WHERE r.user_id=u.user_id AND r.project_key=p.key))))
        RETURNING *`,[accountId,ownerUserId,grant.mode,grant.projectKeys,expectedRevision]);
        if(!rows[0])return null;
        await client.query(`INSERT INTO auth_audit_events(actor,action,target_type,target_id,detail) VALUES($1,'subscription-grant','subscription-account',$2,$3::jsonb)`,[actor,accountId,JSON.stringify(grant)]);
        return publicAccount(rows[0],await referencesFor(client,accountId));
      });
    },

    async disconnect(
      accountId: string,
      actor: string,
      reason?: string,
      action: 'subscription-disconnect' | 'subscription-sign-out' = 'subscription-disconnect',
    ): Promise<PublicSubscriptionAccount | null> {
      return transact(pool, async (client) => {
        const existing = await readRow(client, accountId);
        if (!existing) return null;
        await client.query(
          `UPDATE subscription_accounts SET
             connection_state = 'disconnected',
             project_access_mode='no-project-access',project_access_keys='{}',
             disconnected_at = COALESCE(disconnected_at, clock_timestamp()),
             disconnect_actor = COALESCE(disconnect_actor, $2),
             disconnect_reason = COALESCE(disconnect_reason, $3),
             connection_revision = gen_random_uuid(),
             updated_at = clock_timestamp()
           WHERE account_id = $1`,
          [accountId, actor, reason ?? null],
        );
        await insertAudit(client, {
          action,
          actor,
          detail: {
            accountId,
            provider: existing.provider,
            accountAlias: existing.account_alias,
            ...(reason ? { reason } : {}),
          },
        });
        const row = await readRow(client, accountId);
        return row ? publicAccount(row, await referencesFor(client, accountId)) : null;
      });
    },

    async remove(accountId: string, actor: string, reason?: string): Promise<
      { status: 'removed'; accountId: string }
      | { status: 'disconnected'; removal: 'retained-for-run-history'; account: PublicSubscriptionAccount }
      | null
    > {
      return transact(pool, async (client) => {
        const existing = await readRow(client, accountId);
        if (!existing) return null;
        const references = await referencesFor(client, accountId);
        if (references.length > 0) {
          await client.query(
            `UPDATE subscription_accounts SET
               connection_state = 'disconnected',
             project_access_mode='no-project-access',project_access_keys='{}',
               disconnected_at = COALESCE(disconnected_at, clock_timestamp()),
               disconnect_actor = COALESCE(disconnect_actor, $2),
               disconnect_reason = COALESCE(disconnect_reason, $3),
               connection_revision = gen_random_uuid(),
               updated_at = clock_timestamp()
             WHERE account_id = $1`,
            [accountId, actor, reason ?? null],
          );
          await insertAudit(client, {
            action: 'subscription-remove',
            actor,
            detail: {
              accountId,
              provider: existing.provider,
              accountAlias: existing.account_alias,
              outcome: 'retained-for-run-history',
              ...(reason ? { reason } : {}),
            },
          });
          const row = await readRow(client, accountId);
          if (!row) throw new Error('Referenced subscription account disappeared during removal');
          return {
            status: 'disconnected' as const,
            removal: 'retained-for-run-history' as const,
            account: publicAccount(row, references),
          };
        }
        await insertAudit(client, {
          action: 'subscription-remove',
          actor,
          detail: {
            accountId,
            provider: existing.provider,
            accountAlias: existing.account_alias,
            outcome: 'removed',
            ...(reason ? { reason } : {}),
          },
        });
        await client.query('DELETE FROM subscription_accounts WHERE account_id = $1', [accountId]);
        return { status: 'removed' as const, accountId };
      });
    },
  };
}
