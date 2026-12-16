export function implementationBranch(jiraKey: string, run: number): string {
  return `pc-erwin/${jiraKey.toLowerCase().replace(/[^a-z0-9]+/g, '-')}/run-${run}`;
}
