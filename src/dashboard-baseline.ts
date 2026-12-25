import { fixtureNow } from './dashboard-ui-contract';

export interface ThemeToken {
  readonly cssVar: string;
  readonly value: string;
}

export const dashboardThemeTokens = {
  color: {
    bg: { cssVar: '--bg', value: '#020617' },
    panel: { cssVar: '--panel', value: '#0f172a' },
    line: { cssVar: '--line', value: '#1e293b' },
    lineStrong: { cssVar: '--line-strong', value: '#334155' },
    text: { cssVar: '--text', value: '#f1f5f9' },
    textSoft: { cssVar: '--text-soft', value: '#cbd5e1' },
    muted: { cssVar: '--muted', value: '#94a3b8' },
    accent: { cssVar: '--accent', value: '#0ea5e9' },
    accentText: { cssVar: '--accent-text', value: '#38bdf8' },
    accentFill: { cssVar: '--accent-fill', value: '#0369a1' },
    accentSurface: { cssVar: '--accent-surface', value: '#082f49' },
    accentLine: { cssVar: '--accent-line', value: '#075985' },
    successText: { cssVar: '--success-text', value: '#6ee7b7' },
    successFill: { cssVar: '--success-fill', value: '#047857' },
    successSurface: { cssVar: '--success-surface', value: '#022c22' },
    successLine: { cssVar: '--success-line', value: '#065f46' },
    warningText: { cssVar: '--warning-text', value: '#fbbf24' },
    warningSurface: { cssVar: '--warning-surface', value: '#451a03' },
    warningLine: { cssVar: '--warning-line', value: '#92400e' },
    dangerText: { cssVar: '--danger-text', value: '#fda4af' },
    dangerFill: { cssVar: '--danger-fill', value: '#be123c' },
    dangerSurface: { cssVar: '--danger-surface', value: '#4c0519' },
    dangerLine: { cssVar: '--danger-line', value: '#9f1239' },
    prText: { cssVar: '--pr-text', value: '#a5b4fc' },
    prSurface: { cssVar: '--pr-surface', value: '#1e1b4b' },
    prLine: { cssVar: '--pr-line', value: '#3730a3' },
  },
  type: {
    fontSans: {
      cssVar: '--font-sans',
      value: 'Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    },
    mono: { cssVar: '--mono', value: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' },
    xs: { cssVar: '--text-xs', value: '.6875rem' },
    sm: { cssVar: '--text-sm', value: '.75rem' },
    md: { cssVar: '--text-md', value: '.875rem' },
    base: { cssVar: '--text-base', value: '16px' },
    lg: { cssVar: '--text-lg', value: '1.25rem' },
  },
  spacing: {
    space1: { cssVar: '--space-1', value: '.375rem' },
    space2: { cssVar: '--space-2', value: '.75rem' },
    space3: { cssVar: '--space-3', value: '1rem' },
    space4: { cssVar: '--space-4', value: '1.25rem' },
  },
  radii: {
    sm: { cssVar: '--radius-sm', value: '.25rem' },
    md: { cssVar: '--radius-md', value: '.5rem' },
    lg: { cssVar: '--radius-lg', value: '.75rem' },
    full: { cssVar: '--radius-full', value: '999px' },
  },
} as const satisfies Record<'color' | 'type' | 'spacing' | 'radii', Record<string, ThemeToken>>;

export const TASK_STATUSES = [
  'Ready',
  'In Progress',
  'Awaiting Human',
  'Waiting',
  'Blocked',
  'Failed',
  'Done',
  'Cancelled',
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

export type DashboardBaselineSource =
  | {
      selectedCandidate: 'ai-studio';
      adaptationStatus: 'completed';
      comparisonIssue: number;
      adaptationIssue: number;
      referencePath: string;
      designName: string;
    }
  | {
      selectedCandidate: 'working-ui';
      adaptationStatus: 'skipped';
      comparisonIssue: number;
      adaptationIssue: number;
      skipReason: string;
      designName: string;
    };

export interface DashboardBaselineScreen {
  file: string;
  route: string;
  width: number;
  height: number;
  sha256: string;
}

export interface DashboardBaselineManifest {
  version: 1;
  fixtureNow: string;
  source: DashboardBaselineSource;
  tokens: {
    stylesheet: string;
    module: string;
    groups: ('color' | 'type' | 'spacing' | 'radii')[];
  };
  components: {
    module: string;
    navigation: string[];
    tables: string[];
    statusLabels: string[];
    approvalDialogs: string[];
  };
  screens: DashboardBaselineScreen[];
  baselineReview: {
    reviewedBy: string;
    reason: string;
    updatedAt: string;
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString);
}

export function validateBaselineManifest(input: unknown): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!input || typeof input !== 'object') {
    return { valid: false, errors: ['Manifest must be an object.'] };
  }
  const manifest = input as Record<string, unknown>;
  if (manifest.version !== 1) errors.push('Manifest version must be 1.');
  if (manifest.fixtureNow !== fixtureNow) errors.push(`Manifest fixtureNow must equal ${fixtureNow}.`);

  const source = manifest.source as Record<string, unknown> | undefined;
  if (!source || typeof source !== 'object') {
    errors.push('Manifest source is required.');
  } else {
    if (!isPositiveInt(source.comparisonIssue)) errors.push('source.comparisonIssue must be a positive integer.');
    if (!isPositiveInt(source.adaptationIssue)) errors.push('source.adaptationIssue must be a positive integer.');
    if (!isNonEmptyString(source.designName)) errors.push('source.designName is required.');

    if (source.selectedCandidate === 'ai-studio' && source.adaptationStatus === 'completed') {
      if (!isNonEmptyString(source.referencePath)) {
        errors.push('source.referencePath is required when adaptationStatus is completed.');
      }
    } else if (source.selectedCandidate === 'working-ui' && source.adaptationStatus === 'skipped') {
      if (!isNonEmptyString(source.skipReason)) {
        errors.push('source.skipReason is required when adaptationStatus is skipped.');
      }
    } else {
      errors.push('source must be either a completed ai-studio adaptation or an explicitly skipped working-ui adaptation.');
    }
  }

  const tokens = manifest.tokens as Record<string, unknown> | undefined;
  if (!tokens || typeof tokens !== 'object') {
    errors.push('Manifest tokens metadata is required.');
  } else {
    if (!isNonEmptyString(tokens.stylesheet)) errors.push('tokens.stylesheet is required.');
    if (!isNonEmptyString(tokens.module)) errors.push('tokens.module is required.');
    const groups = Array.isArray(tokens.groups) ? tokens.groups : [];
    for (const required of ['color', 'type', 'spacing', 'radii']) {
      if (!groups.includes(required)) errors.push(`tokens.groups must include ${required}.`);
    }
  }

  const components = manifest.components as Record<string, unknown> | undefined;
  if (!components || typeof components !== 'object') {
    errors.push('Manifest components metadata is required.');
  } else {
    if (!isNonEmptyString(components.module)) errors.push('components.module is required.');
    for (const category of ['navigation', 'tables', 'statusLabels', 'approvalDialogs']) {
      if (!isStringArray(components[category])) {
        errors.push(`components.${category} must be a non-empty list of exported component names.`);
      }
    }
  }

  if (!Array.isArray(manifest.screens) || manifest.screens.length === 0) {
    errors.push('Manifest screens must be a non-empty array.');
  } else {
    for (const [index, screen] of manifest.screens.entries()) {
      const entry = screen as Record<string, unknown>;
      if (!isNonEmptyString(entry?.file)) errors.push(`screens[${index}].file is required.`);
      if (!isNonEmptyString(entry?.route)) errors.push(`screens[${index}].route is required.`);
      if (!isPositiveInt(entry?.width)) errors.push(`screens[${index}].width must be a positive integer.`);
      if (!isPositiveInt(entry?.height)) errors.push(`screens[${index}].height must be a positive integer.`);
      if (typeof entry?.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
        errors.push(`screens[${index}].sha256 must be a 64-character hex digest.`);
      }
    }
  }

  const review = manifest.baselineReview as Record<string, unknown> | undefined;
  if (!review || typeof review !== 'object') {
    errors.push('baselineReview is required.');
  } else {
    if (!isNonEmptyString(review.reviewedBy)) errors.push('baselineReview.reviewedBy is required.');
    if (!isNonEmptyString(review.reason)) errors.push('baselineReview.reason is required.');
    if (!isNonEmptyString(review.updatedAt) || Number.isNaN(Date.parse(review.updatedAt))) {
      errors.push('baselineReview.updatedAt must be a valid ISO-8601 timestamp.');
    }
  }

  return { valid: errors.length === 0, errors };
}
