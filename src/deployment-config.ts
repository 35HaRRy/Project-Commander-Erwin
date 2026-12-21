import type { RunIdentity } from './contracts';
import type { ImplementationGitHubConfig } from './implementation';
import { validDeploymentUrl, type HttpDeploymentProviderConfig } from './deployment';

export interface DeploymentActivityConfig {
  github?: ImplementationGitHubConfig;
  provider?: HttpDeploymentProviderConfig;
  evidenceBaseUrl?: string;
  readPilot?: (run?: RunIdentity) => Promise<unknown>;
}

export function deploymentActivityConfig(
  env: NodeJS.ProcessEnv,
  runtime: Pick<DeploymentActivityConfig, 'evidenceBaseUrl' | 'readPilot'> = {},
): DeploymentActivityConfig {
  const config: DeploymentActivityConfig = {
    ...(runtime.evidenceBaseUrl ? { evidenceBaseUrl: runtime.evidenceBaseUrl } : {}),
    ...(runtime.readPilot ? { readPilot: runtime.readPilot } : {}),
  };
  const keys = ['DEPLOY_PROVIDER_URL', 'DEPLOY_SMOKE_URL', 'DEPLOY_ROLLBACK_URL'] as const;
  if (!keys.some((key) => env[key]?.trim())) return config;
  const deployUrl = env.DEPLOY_PROVIDER_URL?.trim();
  const smokeUrl = env.DEPLOY_SMOKE_URL?.trim();
  const rollbackUrl = env.DEPLOY_ROLLBACK_URL?.trim();
  if (!deployUrl || !smokeUrl || !rollbackUrl) {
    throw new Error('Deployment automation requires DEPLOY_PROVIDER_URL, DEPLOY_SMOKE_URL, and DEPLOY_ROLLBACK_URL together.');
  }
  config.provider = {
    deployUrl: validDeploymentUrl(deployUrl, 'DEPLOY_PROVIDER_URL'),
    smokeUrl: validDeploymentUrl(smokeUrl, 'DEPLOY_SMOKE_URL'),
    rollbackUrl: validDeploymentUrl(rollbackUrl, 'DEPLOY_ROLLBACK_URL'),
    ...(env.DEPLOY_PROVIDER_TOKEN?.trim() ? { token: env.DEPLOY_PROVIDER_TOKEN.trim() } : {}),
  };
  return config;
}
