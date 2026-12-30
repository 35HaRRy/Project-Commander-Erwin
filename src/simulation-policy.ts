export interface SimulationPolicy {
  allowSimulatedWrites: boolean;
  allowDashboardFixtures: boolean;
}

export const SIMULATED_WRITES_DISABLED_MESSAGE =
  'Simulated writes are disabled; set PC_ERWIN_ALLOW_SIMULATIONS=true in development or test environments to enable them.';

export function isTruthyEnvFlag(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === 'true';
}

export function loadSimulationPolicy(env: NodeJS.ProcessEnv = process.env): SimulationPolicy {
  return {
    allowSimulatedWrites: isTruthyEnvFlag(env.PC_ERWIN_ALLOW_SIMULATIONS),
    allowDashboardFixtures: isTruthyEnvFlag(env.PC_ERWIN_ENABLE_DASHBOARD_FIXTURES)
      || isTruthyEnvFlag(env.VITE_ENABLE_DASHBOARD_FIXTURES),
  };
}
