import { createHash } from 'node:crypto';

export type RiskTriggerId =
  | 'authorization'
  | 'payments'
  | 'data-deletion-migration'
  | 'ci-deploy-infra'
  | 'secret-files';

export type ExecutionMode = 'native' | 'subagent-driven';
export type Tier = 'cheap' | 'mid' | 'top';
export type Effort = 'low' | 'medium' | 'high';

export interface Stage1Versions {
  rules: string;
  skills: string;
  prompts: string;
  routing: string;
}

export interface RiskTriggerRule {
  id: RiskTriggerId;
  description: string;
  textPatterns: string[];
  pathPatterns: string[];
}

export interface ModelCandidate {
  model: string;
  provider: string;
  free: boolean;
}

export interface TierRouting {
  workTypes: string[];
  effort: Effort;
  candidates: ModelCandidate[];
}

export interface Stage1Bundle {
  versions: Stage1Versions;
  skills: Record<string, string>;
  prompts: Record<string, string>;
  rules: {
    humanRiskLabel: string;
    riskTriggers: RiskTriggerRule[];
    executionMode: {
      minIndependentSubtasks: number;
      defaultMode: 'native';
    };
  };
  routing: {
    defaultTier: Tier;
    tiers: Record<Tier, TierRouting>;
  };
}

export interface PinnedStage1Bundle {
  versions: Stage1Versions;
  bundleSha256: string;
  bundle: Stage1Bundle;
}

const DEFAULT_STAGE_1_BUNDLE: Stage1Bundle = {
  versions: {
    rules: 'stage1-rules@1.0.0',
    skills: 'stage1-skills@1.0.0',
    prompts: 'stage1-prompts@1.0.0',
    routing: 'stage1-routing@1.0.0',
  },
  skills: {
    superpowers: '522986dabe61efd8bee711a6ffe30df679cf6195',
    'code-review': 'stage1-pinned@1.0.0',
    'domain-modeling': 'stage1-pinned@1.0.0',
  },
  prompts: {
    planner: 'planner@1.0.0',
    implementer: 'implementer@1.0.0',
    'test-writer': 'test-writer@1.0.0',
    reviewer: 'reviewer@1.0.0',
  },
  rules: {
    humanRiskLabel: 'risk',
    riskTriggers: [
      {
        id: 'authorization',
        description: 'Touches authorization, access control, or authentication policies',
        textPatterns: [
          '\\b(?:authz|authn|authorization|authentication|rbac|abac|acl|oauth|oidc|sso|jwt|permission(?:s)?|access[- ]control|role[- ]check)\\b',
        ],
        pathPatterns: [
          '(?:^|/)(?:auth|authz|authn|rbac|acl|permissions|iam|oauth)(?:/|[._-])',
        ],
      },
      {
        id: 'payments',
        description: 'Touches payments, billing, subscriptions, or financial ledgers',
        textPatterns: [
          '\\b(?:payment(?:s)?|billing|stripe|invoice(?:s)?|checkout|refund(?:s)?|payout(?:s)?|charge(?:s)?|subscription(?:s)?|ledger)\\b',
        ],
        pathPatterns: [
          '(?:^|/)(?:payment|payments|billing|stripe|checkout|invoice|invoices|ledger)(?:/|[._-])',
        ],
      },
      {
        id: 'data-deletion-migration',
        description: 'Touches data deletion, destructive queries, or database migrations',
        textPatterns: [
          '\\b(?:migration(?:s)?|migrate|drop\\s+table|alter\\s+table|truncate|data[- ]deletion|delete\\s+(?:data|rows|records)|purge|wipe|backfill)\\b',
        ],
        pathPatterns: [
          '(?:^|/)(?:migrations?|db/\\d+|schema\\.sql)',
          '(?:^|/)[^/]*(?:migration|drop|delete|purge|truncate)[^/]*\\.sql$',
        ],
      },
      {
        id: 'ci-deploy-infra',
        description: 'Touches CI, deployment, or infrastructure configuration',
        textPatterns: [
          '\\b(?:ci/cd|github\\s+actions|workflow(?:s)?|deploy(?:ment)?\\s+(?:pipeline|config|script)|dockerfile|docker\\s+compose|kubernetes|k8s|helm|terraform|infrastructure|iac)\\b',
        ],
        pathPatterns: [
          '(?:^|/)\\.github/workflows/',
          '(?:^|/)(?:Dockerfile(?:\\..+)?|compose(?:\\.[^/]+)?\\.ya?ml|docker-compose(?:\\.[^/]+)?\\.ya?ml)$',
          '(?:^|/)(?:infra|terraform|k8s|helm|deploy)(?:/|$)',
          '\\.tf$',
        ],
      },
      {
        id: 'secret-files',
        description: 'Touches files containing secrets, keys, or credentials',
        textPatterns: [
          '\\b(?:secret(?:s)?\\s+(?:file|key|config)|private[- ]key|signing[- ]key|api[- ]key|credential(?:s)?\\s+file|vault\\s+secret)\\b',
          '(?:^|[^a-z0-9_])(\\.env(?:\\.[a-z0-9_-]+)?)\\b',
        ],
        pathPatterns: [
          '(?:^|/)\\.env(?:\\.[^/]+)?$',
          '\\.(?:pem|key|p12|pfx|jks|keystore)$',
          '(?:^|/)(?:secrets?|credentials?)(?:\\.[^/]+)?$',
        ],
      },
    ],
    executionMode: {
      minIndependentSubtasks: 3,
      defaultMode: 'native',
    },
  },
  routing: {
    defaultTier: 'mid',
    tiers: {
      cheap: {
        workTypes: [
          'intake-classification',
          'log-summary',
          'test-scaffolding',
          'documentation',
          'boilerplate',
        ],
        effort: 'low',
        candidates: [
          { model: 'Haiku', provider: 'anthropic', free: false },
          { model: 'DeepSeek V4.1 Flash Free', provider: 'opencode', free: true },
          { model: 'Tera', provider: 'tera', free: false },
        ],
      },
      mid: {
        workTypes: [
          'standard-feature',
          'test-writing',
          'refactoring',
        ],
        effort: 'medium',
        candidates: [
          { model: 'Sonnet', provider: 'anthropic', free: false },
          { model: 'Sol', provider: 'sol', free: false },
        ],
      },
      top: {
        workTypes: [
          'planning-architecture',
          'hard-bug',
          'security-sensitive-review',
        ],
        effort: 'high',
        candidates: [
          { model: 'Opus', provider: 'anthropic', free: false },
          { model: 'Astra', provider: 'astra', free: false },
        ],
      },
    },
  },
};

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.freeze(value);
    for (const item of Object.values(value as Record<string, unknown>)) {
      deepFreeze(item);
    }
  }
  return value;
}

export function defaultStage1Bundle(): Stage1Bundle {
  return structuredClone(DEFAULT_STAGE_1_BUNDLE);
}

export function hashStage1Bundle(bundle: Stage1Bundle): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(bundle))).digest('hex');
}

export function pinStage1Bundle(bundle: Stage1Bundle = DEFAULT_STAGE_1_BUNDLE): PinnedStage1Bundle {
  const snapshot = structuredClone(bundle);
  const { rules, skills, prompts, routing } = snapshot.versions;
  if (!rules || !skills || !prompts || !routing) {
    throw new Error('Stage 1 bundle requires non-empty rules, skills, prompts, and routing versions.');
  }
  if (!Number.isInteger(snapshot.rules.executionMode.minIndependentSubtasks)
    || snapshot.rules.executionMode.minIndependentSubtasks < 1) {
    throw new Error('minIndependentSubtasks must be a positive integer.');
  }
  for (const rule of snapshot.rules.riskTriggers) {
    for (const pattern of rule.textPatterns) {
      try {
        new RegExp(pattern, 'i');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Invalid textPattern in risk trigger '${rule.id}': ${message}`);
      }
    }
    for (const pattern of rule.pathPatterns) {
      try {
        new RegExp(pattern, 'i');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Invalid pathPattern in risk trigger '${rule.id}': ${message}`);
      }
    }
  }
  const bundleSha256 = hashStage1Bundle(snapshot);
  return deepFreeze({
    versions: { ...snapshot.versions },
    bundleSha256,
    bundle: snapshot,
  });
}
