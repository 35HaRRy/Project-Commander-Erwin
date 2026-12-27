import type { PaletteId, ThemeMode } from './theme';

export type HealthViewId = 'summary' | 'attention' | 'projects' | 'runs';

export type AttentionSubTab = 'all' | 'decisions' | 'stalls';

export type ProjectsSubTab = 'cards' | 'compare';

export type RunsSubTab = 'all' | 'wip' | 'attention' | 'completed';

export type RunsSortKey = 'updated' | 'jiraKey' | 'escalations' | 'status';

export type DrawerSubTab = 'overview' | 'decision' | 'incident' | 'delivery';

export interface WorkspacePreferences {
  themeMode: ThemeMode;
  palette: PaletteId;
}
