export type ThemeMode = 'dark' | 'light';

export type PaletteId = 'ocean' | 'emerald' | 'indigo' | 'amber';

export type StudioView = 'overview' | 'runs' | 'scorecard' | 'proposal';

export type RunsSubTab = 'list' | 'roles' | 'models';

export type ScorecardSubTab = 'matrix' | 'compare';

export type InspectorSubTab = 'summary' | 'evidence' | 'steps';

export interface PaletteOption {
  id: PaletteId;
  label: string;
  swatch: string;
  swatchDark: string;
}

export const PALETTE_OPTIONS: PaletteOption[] = [
  { id: 'ocean', label: 'Ocean', swatch: '#0284c7', swatchDark: '#38bdf8' },
  { id: 'emerald', label: 'Emerald', swatch: '#059669', swatchDark: '#34d399' },
  { id: 'indigo', label: 'Indigo', swatch: '#4f46e5', swatchDark: '#818cf8' },
  { id: 'amber', label: 'Amber', swatch: '#d97706', swatchDark: '#fbbf24' },
];
