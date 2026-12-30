import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

export type Navigate = (path: string, query?: URLSearchParams, replace?: boolean) => void;
type QueryUpdate = (key: string, value: string | null) => void;

// Coalesce related filter changes (e.g. opening Runs with a status filter)
// into one history entry. Always start with the current URL, not a stale render.
export function useQueryUpdater(path: string, navigate: Navigate): QueryUpdate {
  const pending = useRef<Map<string, string | null> | null>(null);
  return useCallback((key: string, value: string | null) => {
    if (!pending.current) {
      pending.current = new Map();
      queueMicrotask(() => {
        const changes = pending.current;
        pending.current = null;
        if (!changes || window.location.pathname.replace(/\/$/, '') !== path.replace(/\/$/, '')) return;
        const next = new URLSearchParams(window.location.search);
        for (const [name, candidate] of changes) {
          if (candidate === null) next.delete(name);
          else next.set(name, candidate);
        }
        navigate(path, next);
      });
    }
    pending.current.set(key, value);
  }, [path, navigate]);
}

// For discrete controls (tabs, buttons and selects). Use useQueryText for controlled text inputs.
export function queryValue<T extends string>(
  query: URLSearchParams, key: string, fallback: T, update: QueryUpdate, allowed?: readonly T[],
): [T, (value: T) => void] {
  const raw = query.get(key);
  const value = raw !== null && (!allowed || allowed.includes(raw as T)) ? raw as T : fallback;
  return [value, (next) => update(key, next === fallback ? null : next)];
}

// React must receive text edits synchronously to preserve the browser's caret.
// Only URL/history updates are coalesced; Back, Forward and deep links still
// remain the source of truth for URL changes from outside this input.
export function useQueryText(
  query: URLSearchParams, key: string, update: QueryUpdate, fallback = '',
): [string, (value: string) => void] {
  const urlValue = query.get(key) ?? fallback;
  const [value, setValue] = useState(urlValue);
  useLayoutEffect(() => {
    setValue(urlValue);
  }, [urlValue]);
  return [value, (next) => {
    setValue(next);
    update(key, next === fallback ? null : next);
  }];
}

export function tabProps(group: string, tab: string, selected: boolean) {
  return {
    id: `${group}-tab-${tab}`,
    role: 'tab',
    'aria-selected': selected,
    'aria-controls': `${group}-panel`,
    tabIndex: selected ? 0 : -1,
  };
}

export function onTabKeyDown(event: KeyboardEvent<HTMLElement>) {
  const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const from = tabs.indexOf(event.target as HTMLButtonElement);
  if (from < 0 || !tabs.length) return;
  let to: number;
  switch (event.key) {
    case 'ArrowLeft': to = (from + tabs.length - 1) % tabs.length; break;
    case 'ArrowRight': to = (from + 1) % tabs.length; break;
    case 'Home': to = 0; break;
    case 'End': to = tabs.length - 1; break;
    default: return;
  }
  event.preventDefault();
  tabs[to].focus();
  tabs[to].click();
}

export function TabPanel({ group, tab, children, enabled = true }: { group: string; tab: string; children: ReactNode; enabled?: boolean }) {
  const previousTab = useRef(tab);
  useEffect(() => {
    if (!enabled || previousTab.current === tab) return;
    previousTab.current = tab;
    const focused = document.activeElement;
    // A jump action may unmount its own button; history may leave focus on
    // a now-inactive tab. Restore focus within this tab group in those cases.
    if (focused === document.body || focused?.id.startsWith(`${group}-tab-`)) {
      document.getElementById(`${group}-tab-${tab}`)?.focus();
    }
  }, [enabled, group, tab]);
  if (!enabled) return <>{children}</>;
  return <div className="dashboard-tabpanel" role="tabpanel" id={`${group}-panel`} aria-labelledby={`${group}-tab-${tab}`} tabIndex={0}>{children}</div>;
}
