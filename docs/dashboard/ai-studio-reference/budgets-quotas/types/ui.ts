export type ThemeMode = 'dark' | 'light';

export type PaletteId = 'cobalt' | 'emerald' | 'amber' | 'indigo' | 'rose';

export interface PaletteOption {
  id: PaletteId;
  label: string;
  swatchLight: string;
  swatchDark: string;
}

export const PALETTE_OPTIONS: PaletteOption[] = [
  { id: 'cobalt', label: 'Cobalt', swatchLight: '#2563eb', swatchDark: '#38bdf8' },
  { id: 'emerald', label: 'Emerald', swatchLight: '#059669', swatchDark: '#34d399' },
  { id: 'amber', label: 'Amber', swatchLight: '#d97706', swatchDark: '#fbbf24' },
  { id: 'indigo', label: 'Indigo', swatchLight: '#4f46e5', swatchDark: '#818cf8' },
  { id: 'rose', label: 'Rose', swatchLight: '#e11d48', swatchDark: '#fb7185' },
];

export type ActiveSection = 'overview' | 'quotas' | 'decisions' | 'waits' | 'budgets';

export type QuotasSubTab = 'both' | 'claude-code' | 'codex';
export type DecisionsSubTab = 'queue' | 'pace';
export type WaitsSubTab = 'all' | 'approval-required' | 'timed-wait';
export type BudgetsSubTab = 'all' | 'attention' | 'global' | 'project' | 'task';
