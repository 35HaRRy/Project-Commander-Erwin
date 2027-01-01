import { useEffect, useRef, useState } from 'react';

export type SnapshotState<T> =
  | { status: 'loading'; data: null; error: null }
  | { status: 'ready'; data: T; error: null }
  | { status: 'error'; data: null; error: string };

export function useRetainedSnapshot<T>(key: string, reload: number, load: () => Promise<T> | T | null, intervalMs = 0) {
  const loader = useRef(load);
  loader.current = load;
  const [snapshot, setSnapshot] = useState<{ key: string; state: SnapshotState<T>; refreshError: string | null; readStartedAt: number }>({
    key, state: { status: 'loading', data: null, error: null }, refreshError: null, readStartedAt: 0,
  });
  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    const loadSnapshot = loader.current;
    const run = async () => {
      if (inFlight) return;
      inFlight = true;
      const readStartedAt = performance.now();
      try {
        const data = await loadSnapshot();
        if (!cancelled && data !== null) setSnapshot({ key, state: { status: 'ready', data, error: null }, refreshError: null, readStartedAt });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const status = typeof error === 'object' && error !== null && 'status' in error ? error.status : null;
        if (!cancelled) setSnapshot(current => status !== 401 && status !== 403 && current.key === key && current.state.status === 'ready'
          ? { ...current, refreshError: message }
          : { key, state: { status: 'error', data: null, error: message }, refreshError: null, readStartedAt: 0 });
      } finally { inFlight = false; }
    };
    void run();
    const timer = intervalMs ? window.setInterval(() => void run(), intervalMs) : null;
    return () => { cancelled = true; if (timer !== null) window.clearInterval(timer); };
  }, [key, reload, intervalMs]);
  // Never show a previous Project/Task when the query scope changes.
  const visible = snapshot.key === key ? snapshot : { key, state: { status: 'loading', data: null, error: null } as SnapshotState<T>, refreshError: null, readStartedAt: 0 };
  return { ...visible, setState: (state: SnapshotState<T>) => setSnapshot(current => ({ key, state, refreshError: null, readStartedAt: current.readStartedAt })) };
}
