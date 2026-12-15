import type { SimulatedTaskInput } from './contracts';

export function triageTaskForScheduledFiles(task: SimulatedTaskInput | undefined, plannedFiles: string[] | undefined): SimulatedTaskInput | undefined {
  if (!plannedFiles?.length) return task;
  return { ...(task ?? {}), affectedPaths: [...plannedFiles] };
}
