import { posix } from 'node:path';

export class SharedMemoryWriteForbiddenError extends Error {
  readonly paths: string[];
  readonly workerRole: string;

  constructor(paths: readonly string[], workerRole = 'worker') {
    const unique = [...new Set(paths)];
    super(
      `Direct shared memory write blocked for ${workerRole}: ${unique.join(', ')}. Workers cannot write shared memory directly; record a memory proposal event instead.`,
    );
    this.name = 'SharedMemoryWriteForbiddenError';
    this.paths = unique;
    this.workerRole = workerRole;
  }
}

function normalizeForMemoryCheck(inputPath: string): string {
  const replaced = inputPath.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  const normalized = posix.normalize(replaced).replace(/^\.\//, '').replace(/\/+$/, '');
  return normalized.toLowerCase();
}

export function isSharedMemoryPath(inputPath: string): boolean {
  if (!inputPath || !inputPath.trim()) return false;
  const normalized = normalizeForMemoryCheck(inputPath);
  if (!normalized || normalized === '.') return false;
  const segments = normalized.split('/');
  const first = segments[0];
  const second = segments[1];
  if (first === 'memory' || first === 'skills') return true;
  if ((first === '.agents' || first === '.devin' || first === '.claude') && second === 'skills') {
    return true;
  }
  return false;
}

export function assertWorkerCannotWriteSharedMemory(
  paths: readonly string[],
  workerRole = 'worker',
): void {
  const blocked = paths.filter((path) => isSharedMemoryPath(path));
  if (blocked.length > 0) {
    throw new SharedMemoryWriteForbiddenError(blocked, workerRole);
  }
}
