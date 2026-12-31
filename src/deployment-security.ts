import type { ClientBase } from 'pg';
import { isIP } from 'node:net';
import { configuredPublicOrigin } from './public-origin';
import { hashToken, parseEnvServiceTokenEntries } from './auth';
import { maintenanceRolePassword } from './maintenance';

export type DeploymentService =
  | 'migrate'
  | 'api'
  | 'worker'
  | 'maintenance-worker'
  | 'maintenance-api';

export const LEGACY_LOCAL_SECRETS: ReadonlySet<string> = new Set([
  'local-postgres',
  'local-event-writer',
  'local-event-reader',
  'local-control-writer',
  'local-maintenance-writer',
  'local-maintenance-reader',
  'local-maintenance-token',
  'local-erwin-service-token',
  'local-fixture-token',
]);

export const APPLICATION_ROLES = [
  { role: 'event_writer', envVar: 'EVENT_WRITER_PASSWORD' },
  { role: 'event_reader', envVar: 'EVENT_READER_PASSWORD' },
  { role: 'control_writer', envVar: 'CONTROL_WRITER_PASSWORD' },
  { role: 'maintenance_writer', envVar: 'MAINTENANCE_WRITER_PASSWORD' },
  { role: 'maintenance_reader', envVar: 'MAINTENANCE_READER_PASSWORD' },
] as const;

const STUB_GITHUB_HOSTS = new Set([
  'github-stub',
  'localhost',
  '127.0.0.1',
  '::1',
  '[::1]',
  '0.0.0.0',
]);

export function isProductionMode(env: NodeJS.ProcessEnv): boolean {
  return env.ERWIN_DEPLOYMENT_MODE?.trim().toLowerCase() === 'production';
}

function assertNonLegacySecret(name: string, value: string | undefined): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    throw new Error(`${name} is required in production mode.`);
  }
  if (LEGACY_LOCAL_SECRETS.has(trimmed)) {
    throw new Error(`${name} must not use a legacy local default secret in production mode.`);
  }
  return trimmed;
}

export function resolveDatabaseConnectionString(
  urlValue: string | undefined,
  passwordOverride: string | undefined,
): string | undefined {
  const trimmed = urlValue?.trim();
  if (!trimmed) return undefined;
  if (!passwordOverride) return trimmed;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Database URL must be a valid PostgreSQL connection URL.');
  }
  parsed.password = encodeURIComponent(passwordOverride);
  return parsed.toString();
}

function assertDatabaseUrlSecret(
  name: string,
  value: string | undefined,
  passwordOverride?: string,
): void {
  const resolved = resolveDatabaseConnectionString(value, passwordOverride);
  if (!resolved) {
    throw new Error(`${name} is required in production mode.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(resolved);
  } catch {
    throw new Error(`${name} must be a valid PostgreSQL connection URL.`);
  }
  const password = decodeURIComponent(parsed.password);
  assertNonLegacySecret(`${name} password`, password);
}

function assertRealGitHubApiUrl(name: string, value: string | undefined): void {
  const trimmed = value?.trim();
  if (!trimmed) return;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${name} must be a valid HTTPS GitHub API URL in production mode.`);
  }
  if (parsed.protocol !== 'https:' || STUB_GITHUB_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`${name} must point to a real HTTPS GitHub API endpoint, not a local stub (${trimmed}).`);
  }
}

const LEGACY_LOCAL_SECRET_HASHES: ReadonlySet<string> = new Set(
  Array.from(LEGACY_LOCAL_SECRETS, (secret) => hashToken(secret)),
);

function assertServiceTokensNonLegacy(env: NodeJS.ProcessEnv, required: boolean): number {
  const entries = parseEnvServiceTokenEntries(env.ERWIN_SERVICE_TOKENS);
  if (required && entries.length === 0) {
    throw new Error('ERWIN_SERVICE_TOKENS is required in production mode.');
  }
  for (const entry of entries) {
    if (LEGACY_LOCAL_SECRET_HASHES.has(entry.tokenHash)) {
      throw new Error(`ERWIN_SERVICE_TOKENS entry "${entry.principal.tokenId}" must not use a legacy local default token in production mode.`);
    }
  }
  return entries.length;
}

export function assertProductionRuntimeConfig(service: DeploymentService, env: NodeJS.ProcessEnv): void {
  if (service === 'maintenance-worker' && env.MAINTENANCE_MIGRATION_DATABASE_URL?.trim()) {
    throw new Error(
      'MAINTENANCE_MIGRATION_DATABASE_URL is retired: owner-level maintenance migrations must run through the migrate service.',
    );
  }

  if (!isProductionMode(env)) return;

  switch (service) {
    case 'migrate':
      assertDatabaseUrlSecret('MIGRATION_DATABASE_URL', env.MIGRATION_DATABASE_URL, env.MIGRATION_DATABASE_PASSWORD);
      for (const { envVar } of APPLICATION_ROLES) {
        assertNonLegacySecret(envVar, env[envVar]);
      }
      return;

    case 'api':
      assertDatabaseUrlSecret('DATABASE_URL', env.DATABASE_URL, env.DATABASE_PASSWORD);
      assertServiceTokensNonLegacy(env, true);
      assertRealGitHubApiUrl('AGENT_ASSIGNMENT_GITHUB_API_URL', env.AGENT_ASSIGNMENT_GITHUB_API_URL);
      assertNonLegacySecret(
        'AGENT_ASSIGNMENT_GITHUB_TOKEN',
        env.AGENT_ASSIGNMENT_GITHUB_TOKEN ?? env.GH_TOKEN ?? env.GITHUB_TOKEN,
      );
      configuredPublicOrigin(env.PC_ERWIN_PUBLIC_API_URL, true);
      if (!env.ERWIN_TRUSTED_HTTP_PROXIES || !isIP(env.ERWIN_TRUSTED_HTTP_PROXIES)) {
        throw new Error('Production ERWIN_TRUSTED_HTTP_PROXIES must name the exact immediate HTTPS ingress proxy IP.');
      }
      return;

    case 'worker':
      assertDatabaseUrlSecret('DATABASE_URL', env.DATABASE_URL, env.DATABASE_PASSWORD);
      assertRealGitHubApiUrl('IMPLEMENTATION_GITHUB_API_URL', env.IMPLEMENTATION_GITHUB_API_URL);
      if (env.GH_TOKEN?.trim()) assertNonLegacySecret('GH_TOKEN', env.GH_TOKEN);
      if (env.GITHUB_TOKEN?.trim()) assertNonLegacySecret('GITHUB_TOKEN', env.GITHUB_TOKEN);
      configuredPublicOrigin(env.PC_ERWIN_PUBLIC_API_URL, true);
      return;

    case 'maintenance-worker':
      assertNonLegacySecret(
        'MAINTENANCE_WRITER_PASSWORD',
        maintenanceRolePassword(env, 'MAINTENANCE_WRITER', 'maintenance_writer'),
      );
      assertNonLegacySecret(
        'MAINTENANCE_READER_PASSWORD',
        maintenanceRolePassword(env, 'MAINTENANCE_READER', 'maintenance_reader'),
      );
      configuredPublicOrigin(env.PC_ERWIN_PUBLIC_API_URL, true);
      return;

    case 'maintenance-api': {
      assertNonLegacySecret(
        'MAINTENANCE_WRITER_PASSWORD',
        maintenanceRolePassword(env, 'MAINTENANCE_WRITER', 'maintenance_writer'),
      );
      const tokenCount = assertServiceTokensNonLegacy(env, false);
      const maintenanceToken = env.MAINTENANCE_API_TOKEN?.trim();
      if (maintenanceToken) {
        assertNonLegacySecret('MAINTENANCE_API_TOKEN', maintenanceToken);
      } else if (tokenCount === 0) {
        throw new Error('MAINTENANCE_API_TOKEN or ERWIN_SERVICE_TOKENS is required in production mode.');
      }
      return;
    }
  }
}

export async function synchronizeApplicationRolePasswords(
  client: ClientBase,
  env: NodeJS.ProcessEnv,
  log: (message: string) => void = () => undefined,
): Promise<string[]> {
  const production = isProductionMode(env);
  const rotated: string[] = [];
  for (const { role, envVar } of APPLICATION_ROLES) {
    const raw = env[envVar]?.trim();
    if (!raw) {
      if (production) {
        throw new Error(`${envVar} is required to synchronize role ${role} in production mode.`);
      }
      continue;
    }
    if (production) {
      assertNonLegacySecret(envVar, raw);
    }
    const { rows } = await client.query<{ literal: string }>('SELECT quote_literal($1) AS literal', [raw]);
    await client.query(`ALTER ROLE ${role} PASSWORD ${rows[0].literal}`);
    rotated.push(role);
  }
  if (rotated.length > 0) {
    log(`Synchronized PostgreSQL role credentials for: ${rotated.join(', ')}`);
  }
  return rotated;
}
