import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type {
  MemoryProposalEvent,
  MemoryScope,
  MemoryType,
  ProposalEvidenceItem,
  ProposalSourceKind,
} from './retro-memory';

export type ConsolidationTriggerKind = 'task-close' | 'weekly';
export type ConsolidationChangeKind = 'memory' | 'rule' | 'skill';
export type ConsolidationConflictKind =
  | 'proposal-vs-proposal'
  | 'proposal-vs-active'
  | 'conflicting-invalidation';
export type ConflictResolutionKind =
  | 'keep-existing'
  | 'accept-proposal'
  | 'merge-custom'
  | 'reject-all';

export interface MemoryEntryRecord {
  entryId: string;
  scope: MemoryScope;
  projectKey: string | null;
  changeKind: ConsolidationChangeKind;
  memoryType: MemoryType;
  topicKey: string;
  targetPath: string;
  status: 'active' | 'superseded' | 'invalidated';
  currentVersion: number;
  currentRevisionId: string;
  title: string;
  lesson: string;
  lessonHash: string;
  evidence: ProposalEvidenceItem[];
  createdAt: string;
  updatedAt: string;
}

export interface MemoryEntryRevisionRecord {
  revisionId: string;
  entryId: string;
  version: number;
  action: 'created' | 'updated' | 'invalidated' | 'superseded';
  scope: MemoryScope;
  projectKey: string | null;
  changeKind: ConsolidationChangeKind;
  memoryType: MemoryType;
  topicKey: string;
  targetPath: string;
  title: string;
  lesson: string;
  lessonHash: string;
  evidence: ProposalEvidenceItem[];
  sourceProposalEventIds: string[];
  supersedesRevisionId: string | null;
  invalidatesEntryId: string | null;
  consolidationRunId: string | null;
  prBatchId: string | null;
  prUrl: string | null;
  approvedBy: string;
  approvedAt: string;
  recordedAt: string;
}

export interface PlannedConsolidationChange {
  action: 'create' | 'update' | 'invalidate';
  entryId: string;
  existingEntryId: string | null;
  existingRevisionId: string | null;
  scope: MemoryScope;
  projectKey: string | null;
  changeKind: ConsolidationChangeKind;
  memoryType: MemoryType;
  topicKey: string;
  targetPath: string;
  title: string;
  lesson: string;
  lessonHash: string;
  evidence: ProposalEvidenceItem[];
  sourceProposalEventIds: string[];
  invalidatesEntryId: string | null;
}

export interface CompetingProposalSummary {
  eventId: string;
  jiraKey: string;
  run: number;
  proposalKind: MemoryProposalEvent['proposalKind'];
  sourceKind: ProposalSourceKind;
  title: string;
  lesson: string;
  lessonHash: string;
  evidence: ProposalEvidenceItem[];
  occurredAt: string;
}

export interface PlannedConsolidationConflict {
  scope: MemoryScope;
  projectKey: string | null;
  changeKind: ConsolidationChangeKind;
  memoryType: MemoryType;
  topicKey: string;
  targetPath: string;
  conflictKind: ConsolidationConflictKind;
  existingEntryId: string | null;
  existingRevisionId: string | null;
  existingLesson: string | null;
  competingProposals: CompetingProposalSummary[];
  sourceProposalEventIds: string[];
}

export interface PlannedDeduplicatedLink {
  proposalEventId: string;
  disposition: 'deduplicated' | 'deduplicated-active';
  existingEntryId: string | null;
  representativeEventId: string | null;
}

export interface ConsolidationPlan {
  changes: PlannedConsolidationChange[];
  conflicts: PlannedConsolidationConflict[];
  deduplicatedLinks: PlannedDeduplicatedLink[];
}

export interface EffectiveMemoryEntry {
  entryId: string;
  revisionId: string;
  version: number;
  scope: MemoryScope;
  projectKey: string | null;
  changeKind: ConsolidationChangeKind;
  memoryType: MemoryType;
  topicKey: string;
  targetPath: string;
  title: string;
  lesson: string;
  lessonHash: string;
  precedence: 'project-overrides-global' | 'project-only' | 'global-default';
  overriddenGlobalEntryId: string | null;
}

export interface OverriddenGlobalMemoryEntry {
  entryId: string;
  revisionId: string;
  version: number;
  changeKind: ConsolidationChangeKind;
  topicKey: string;
  targetPath: string;
  overriddenByEntryId: string;
}

export interface ResolvedEffectiveMemory {
  projectKey: string;
  effectiveEntries: EffectiveMemoryEntry[];
  overriddenGlobalEntries: OverriddenGlobalMemoryEntry[];
  snapshotSha256: string;
}

export interface RenderedConsolidationFile {
  path: string;
  content: string;
  changeKind: ConsolidationChangeKind;
  entryId: string;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = canonicalize((value as Record<string, unknown>)[key]);
      if (item !== undefined) result[key] = item;
    }
    return result;
  }
  return value;
}

export function normalizePath(inputPath: string): string {
  const replaced = inputPath.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  return posix.normalize(replaced).replace(/^\.\//, '').replace(/\/+$/, '');
}

export function normalizeLesson(lesson: string): string {
  return lesson.replace(/\s+/g, ' ').trim().toLowerCase();
}

export function computeLessonHash(lesson: string): string {
  return createHash('sha256').update(normalizeLesson(lesson)).digest('hex');
}

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return slug || 'general';
}

export function classifyChangeKind(
  targetPath: string,
  proposalKind: MemoryProposalEvent['proposalKind'],
): ConsolidationChangeKind {
  const lower = normalizePath(targetPath).toLowerCase();
  const segments = lower.split('/');
  const first = segments[0] ?? '';
  const second = segments[1] ?? '';

  if (
    proposalKind === 'skill'
    || first === 'skills'
    || ((first === '.agents' || first === '.devin' || first === '.claude') && second === 'skills')
    || lower.endsWith('/skill.md')
  ) {
    return 'skill';
  }

  if (
    lower === 'agents.md'
    || lower === 'claude.md'
    || first === 'rules'
    || (first === 'docs' && second === 'standards')
    || ((first === '.agents' || first === '.devin' || first === '.claude') && second === 'rules')
  ) {
    return 'rule';
  }

  return 'memory';
}

export function deriveTopicKey(
  targetPath: string,
  title: string,
  changeKind: ConsolidationChangeKind,
): string {
  const normalized = normalizePath(targetPath);
  const lower = normalized.toLowerCase();
  const segments = lower.split('/').filter(Boolean);

  if (changeKind === 'skill') {
    const skillIndex = segments.indexOf('skills');
    if (skillIndex >= 0 && segments[skillIndex + 1] && segments[skillIndex + 1] !== 'skill.md') {
      return slugify(segments[skillIndex + 1]);
    }
    return slugify(title);
  }

  const last = segments[segments.length - 1] ?? '';
  const stem = last.replace(/\.md$/i, '');
  if (!stem || stem === 'agents' || stem === 'claude' || stem === 'index' || stem === 'readme') {
    return slugify(title);
  }
  return slugify(stem);
}

export function buildEntryId(
  scope: MemoryScope,
  projectKey: string | null,
  changeKind: ConsolidationChangeKind,
  topicKey: string,
): string {
  const prefix = changeKind === 'memory' ? 'mem' : changeKind;
  const scopePart = scope === 'project' && projectKey ? projectKey.toLowerCase() : 'global';
  const digest = createHash('sha256')
    .update(`${scope}|${projectKey ?? ''}|${changeKind}|${topicKey}`)
    .digest('hex')
    .slice(0, 8);
  return `${prefix}-${scopePart}-${topicKey.slice(0, 60)}-${digest}`.slice(0, 120);
}

function mergeEvidence(groups: readonly (readonly ProposalEvidenceItem[])[]): ProposalEvidenceItem[] {
  const seen = new Set<string>();
  const merged: ProposalEvidenceItem[] = [];
  for (const list of groups) {
    for (const item of list) {
      const key = `${item.source}|${item.ref}|${item.summary.trim().toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push({ ...item });
      }
    }
  }
  return merged;
}

function toCompetingSummary(proposal: MemoryProposalEvent): CompetingProposalSummary {
  return {
    eventId: proposal.eventId,
    jiraKey: proposal.jiraKey,
    run: proposal.run,
    proposalKind: proposal.proposalKind,
    sourceKind: proposal.sourceKind,
    title: proposal.title,
    lesson: proposal.lesson,
    lessonHash: computeLessonHash(proposal.lesson),
    evidence: proposal.evidence.map((item) => ({ ...item })),
    occurredAt: proposal.occurredAt,
  };
}

export function planConsolidation(
  pendingProposals: readonly MemoryProposalEvent[],
  activeEntries: readonly MemoryEntryRecord[],
): ConsolidationPlan {
  const activeByEntryId = new Map<string, MemoryEntryRecord>();
  const activeByGroupKey = new Map<string, MemoryEntryRecord>();
  for (const entry of activeEntries) {
    if (entry.status !== 'active') continue;
    activeByEntryId.set(entry.entryId, entry);
    const groupKey = `${entry.scope}|${entry.projectKey ?? ''}|${entry.changeKind}|${entry.topicKey}`;
    activeByGroupKey.set(groupKey, entry);
  }

  const sorted = [...pendingProposals].sort(
    (a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.eventId.localeCompare(b.eventId),
  );

  interface GroupedProposals {
    scope: MemoryScope;
    projectKey: string | null;
    changeKind: ConsolidationChangeKind;
    memoryType: MemoryType;
    topicKey: string;
    targetPath: string;
    existingEntry: MemoryEntryRecord | null;
    proposals: MemoryProposalEvent[];
  }

  const groups = new Map<string, GroupedProposals>();
  for (const proposal of sorted) {
    const invalidatedTarget = proposal.proposalKind === 'invalidation' && proposal.invalidatesEntryId
      ? activeByEntryId.get(proposal.invalidatesEntryId) ?? null
      : null;
    const changeKind = invalidatedTarget?.changeKind
      ?? classifyChangeKind(proposal.targetPath, proposal.proposalKind);
    const scope = invalidatedTarget?.scope ?? proposal.scope;
    const projectKey = invalidatedTarget ? invalidatedTarget.projectKey : proposal.projectKey;
    const topicKey = invalidatedTarget?.topicKey
      ?? deriveTopicKey(proposal.targetPath, proposal.title, changeKind);
    const targetPath = invalidatedTarget?.targetPath ?? normalizePath(proposal.targetPath);
    const groupKey = `${scope}|${projectKey ?? ''}|${changeKind}|${topicKey}`;
    const existingEntry = invalidatedTarget ?? activeByGroupKey.get(groupKey) ?? null;

    let group = groups.get(groupKey);
    if (!group) {
      group = {
        scope,
        projectKey,
        changeKind,
        memoryType: invalidatedTarget?.memoryType ?? proposal.memoryType,
        topicKey,
        targetPath,
        existingEntry,
        proposals: [],
      };
      groups.set(groupKey, group);
    }
    group.proposals.push(proposal);
  }

  const changes: PlannedConsolidationChange[] = [];
  const conflicts: PlannedConsolidationConflict[] = [];
  const deduplicatedLinks: PlannedDeduplicatedLink[] = [];

  for (const group of groups.values()) {
    // Deduplicate identical lesson hashes within the group, keeping earliest as representative
    const byLessonHash = new Map<string, {
      representative: MemoryProposalEvent;
      members: MemoryProposalEvent[];
    }>();

    for (const proposal of group.proposals) {
      const hash = computeLessonHash(proposal.lesson);
      const bucket = byLessonHash.get(hash);
      if (!bucket) {
        byLessonHash.set(hash, { representative: proposal, members: [proposal] });
      } else {
        bucket.members.push(proposal);
      }
    }

    const buckets = [...byLessonHash.values()];
    const hasInvalidation = group.proposals.some((item) => item.proposalKind === 'invalidation');
    const allInvalidations = group.proposals.every((item) => item.proposalKind === 'invalidation');

    if (buckets.length > 1) {
      const conflictKind: ConsolidationConflictKind = allInvalidations
        ? 'conflicting-invalidation'
        : 'proposal-vs-proposal';
      conflicts.push({
        scope: group.scope,
        projectKey: group.projectKey,
        changeKind: group.changeKind,
        memoryType: group.memoryType,
        topicKey: group.topicKey,
        targetPath: group.targetPath,
        conflictKind,
        existingEntryId: group.existingEntry?.entryId ?? null,
        existingRevisionId: group.existingEntry?.currentRevisionId ?? null,
        existingLesson: group.existingEntry?.lesson ?? null,
        competingProposals: buckets.map((bucket) => toCompetingSummary(bucket.representative)),
        sourceProposalEventIds: group.proposals.map((item) => item.eventId),
      });
      continue;
    }

    const onlyBucket = buckets[0];
    const representative = onlyBucket.representative;
    const lessonHash = computeLessonHash(representative.lesson);
    const allEventIds = onlyBucket.members.map((item) => item.eventId);
    const mergedEvidence = mergeEvidence(onlyBucket.members.map((item) => item.evidence));

    if (group.existingEntry) {
      if (group.existingEntry.lessonHash === lessonHash) {
        for (const member of onlyBucket.members) {
          deduplicatedLinks.push({
            proposalEventId: member.eventId,
            disposition: 'deduplicated-active',
            existingEntryId: group.existingEntry.entryId,
            representativeEventId: null,
          });
        }
        continue;
      }

      if (!hasInvalidation) {
        conflicts.push({
          scope: group.scope,
          projectKey: group.projectKey,
          changeKind: group.changeKind,
          memoryType: group.memoryType,
          topicKey: group.topicKey,
          targetPath: group.targetPath,
          conflictKind: 'proposal-vs-active',
          existingEntryId: group.existingEntry.entryId,
          existingRevisionId: group.existingEntry.currentRevisionId,
          existingLesson: group.existingEntry.lesson,
          competingProposals: [toCompetingSummary(representative)],
          sourceProposalEventIds: allEventIds,
        });
        continue;
      }

      const invalidationProposal = onlyBucket.members.find((item) => item.proposalKind === 'invalidation') ?? representative;
      if (
        invalidationProposal.invalidatesEntryId
        && invalidationProposal.invalidatesEntryId !== group.existingEntry.entryId
      ) {
        conflicts.push({
          scope: group.scope,
          projectKey: group.projectKey,
          changeKind: group.changeKind,
          memoryType: group.memoryType,
          topicKey: group.topicKey,
          targetPath: group.targetPath,
          conflictKind: 'conflicting-invalidation',
          existingEntryId: group.existingEntry.entryId,
          existingRevisionId: group.existingEntry.currentRevisionId,
          existingLesson: group.existingEntry.lesson,
          competingProposals: [toCompetingSummary(invalidationProposal)],
          sourceProposalEventIds: allEventIds,
        });
        continue;
      }

      // Verified invalidation targeting the existing entry
      for (const duplicate of onlyBucket.members.slice(1)) {
        deduplicatedLinks.push({
          proposalEventId: duplicate.eventId,
          disposition: 'deduplicated',
          existingEntryId: group.existingEntry.entryId,
          representativeEventId: representative.eventId,
        });
      }
      changes.push({
        action: 'invalidate',
        entryId: group.existingEntry.entryId,
        existingEntryId: group.existingEntry.entryId,
        existingRevisionId: group.existingEntry.currentRevisionId,
        scope: group.scope,
        projectKey: group.projectKey,
        changeKind: group.changeKind,
        memoryType: group.memoryType,
        topicKey: group.topicKey,
        targetPath: group.targetPath,
        title: invalidationProposal.title,
        lesson: invalidationProposal.lesson.trim(),
        lessonHash,
        evidence: mergedEvidence,
        sourceProposalEventIds: allEventIds,
        invalidatesEntryId: group.existingEntry.entryId,
      });
      continue;
    }

    // New entry (or invalidation referencing an entry ID not currently active)
    for (const duplicate of onlyBucket.members.slice(1)) {
      deduplicatedLinks.push({
        proposalEventId: duplicate.eventId,
        disposition: 'deduplicated',
        existingEntryId: null,
        representativeEventId: representative.eventId,
      });
    }
    const entryId = (hasInvalidation && representative.invalidatesEntryId)
      ? representative.invalidatesEntryId
      : buildEntryId(group.scope, group.projectKey, group.changeKind, group.topicKey);
    changes.push({
      action: hasInvalidation ? 'invalidate' : 'create',
      entryId,
      existingEntryId: null,
      existingRevisionId: null,
      scope: group.scope,
      projectKey: group.projectKey,
      changeKind: group.changeKind,
      memoryType: group.memoryType,
      topicKey: group.topicKey,
      targetPath: group.targetPath,
      title: representative.title,
      lesson: representative.lesson.trim(),
      lessonHash,
      evidence: mergedEvidence,
      sourceProposalEventIds: allEventIds,
      invalidatesEntryId: hasInvalidation ? (representative.invalidatesEntryId ?? entryId) : null,
    });
  }

  return { changes, conflicts, deduplicatedLinks };
}

export function resolveEffectiveMemory(
  projectKey: string,
  activeEntries: readonly MemoryEntryRecord[],
): ResolvedEffectiveMemory {
  const globalByTopic = new Map<string, MemoryEntryRecord>();
  const projectByTopic = new Map<string, MemoryEntryRecord>();

  for (const entry of activeEntries) {
    if (entry.status !== 'active') continue;
    const key = `${entry.changeKind}:${entry.topicKey}`;
    if (entry.scope === 'global') {
      globalByTopic.set(key, entry);
    } else if (entry.scope === 'project' && entry.projectKey === projectKey) {
      projectByTopic.set(key, entry);
    }
  }

  const allKeys = [...new Set([...globalByTopic.keys(), ...projectByTopic.keys()])].sort();
  const effectiveEntries: EffectiveMemoryEntry[] = [];
  const overriddenGlobalEntries: OverriddenGlobalMemoryEntry[] = [];

  for (const key of allKeys) {
    const projectEntry = projectByTopic.get(key);
    const globalEntry = globalByTopic.get(key);

    if (projectEntry) {
      effectiveEntries.push({
        entryId: projectEntry.entryId,
        revisionId: projectEntry.currentRevisionId,
        version: projectEntry.currentVersion,
        scope: 'project',
        projectKey: projectEntry.projectKey,
        changeKind: projectEntry.changeKind,
        memoryType: projectEntry.memoryType,
        topicKey: projectEntry.topicKey,
        targetPath: projectEntry.targetPath,
        title: projectEntry.title,
        lesson: projectEntry.lesson,
        lessonHash: projectEntry.lessonHash,
        precedence: globalEntry ? 'project-overrides-global' : 'project-only',
        overriddenGlobalEntryId: globalEntry ? globalEntry.entryId : null,
      });
      if (globalEntry) {
        overriddenGlobalEntries.push({
          entryId: globalEntry.entryId,
          revisionId: globalEntry.currentRevisionId,
          version: globalEntry.currentVersion,
          changeKind: globalEntry.changeKind,
          topicKey: globalEntry.topicKey,
          targetPath: globalEntry.targetPath,
          overriddenByEntryId: projectEntry.entryId,
        });
      }
    } else if (globalEntry) {
      effectiveEntries.push({
        entryId: globalEntry.entryId,
        revisionId: globalEntry.currentRevisionId,
        version: globalEntry.currentVersion,
        scope: 'global',
        projectKey: null,
        changeKind: globalEntry.changeKind,
        memoryType: globalEntry.memoryType,
        topicKey: globalEntry.topicKey,
        targetPath: globalEntry.targetPath,
        title: globalEntry.title,
        lesson: globalEntry.lesson,
        lessonHash: globalEntry.lessonHash,
        precedence: 'global-default',
        overriddenGlobalEntryId: null,
      });
    }
  }

  const snapshotSha256 = createHash('sha256')
    .update(JSON.stringify(canonicalize({
      projectKey,
      effectiveEntries,
      overriddenGlobalEntries,
    })))
    .digest('hex');

  return {
    projectKey,
    effectiveEntries,
    overriddenGlobalEntries,
    snapshotSha256,
  };
}

export function renderConsolidationFiles(
  changes: readonly PlannedConsolidationChange[],
): RenderedConsolidationFile[] {
  return changes.map((change) => {
    const evidenceLines = change.evidence
      .map((item) => `- [${item.source}] ${item.ref}: ${item.summary}`)
      .join('\n');
    const content = [
      `# ${change.title}`,
      '',
      `- Entry ID: \`${change.entryId}\``,
      `- Scope: \`${change.scope}\`${change.projectKey ? ` (\`${change.projectKey}\`)` : ''}`,
      `- Kind: \`${change.changeKind}\` (\`${change.memoryType}\`)`,
      `- Action: \`${change.action}\``,
      ...(change.invalidatesEntryId ? [`- Invalidates: \`${change.invalidatesEntryId}\``] : []),
      '',
      '## Approved Guidance',
      '',
      change.lesson,
      '',
      '## Evidence',
      '',
      evidenceLines,
      '',
    ].join('\n');
    return {
      path: change.targetPath,
      content,
      changeKind: change.changeKind,
      entryId: change.entryId,
    };
  });
}

export function buildConsolidationApprovalArtifact(input: {
  batchId: string;
  scope: MemoryScope;
  projectKey: string | null;
  changes: readonly PlannedConsolidationChange[];
  conflictIds: readonly string[];
}): {
  path: string;
  content: string;
  approvalMarker: string;
} {
  const payload = canonicalize({
    schema: 'pc-erwin/memory-consolidation-approval/v1',
    batchId: input.batchId,
    scope: input.scope,
    projectKey: input.projectKey,
    changes: input.changes.map((item) => ({
      action: item.action,
      entryId: item.entryId,
      changeKind: item.changeKind,
      topicKey: item.topicKey,
      targetPath: item.targetPath,
      title: item.title,
      lesson: item.lesson,
      lessonHash: item.lessonHash,
      sourceProposalEventIds: [...item.sourceProposalEventIds].sort(),
    })),
    conflictIds: [...input.conflictIds].sort(),
  });
  const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const approvalMarker = `memory-consolidation-sha256:${digest}`;
  const artifact = canonicalize({
    ...(payload as Record<string, unknown>),
    approvalMarker,
  });
  return {
    path: `.pc-erwin/memory-consolidation/${input.batchId}.json`,
    content: `${JSON.stringify(artifact, null, 2)}\n`,
    approvalMarker,
  };
}

export function renderConsolidationPrBody(input: {
  batchId: string;
  triggerKind: ConsolidationTriggerKind;
  scope: MemoryScope;
  projectKey: string | null;
  changes: readonly PlannedConsolidationChange[];
  conflicts: readonly {
    conflictId: string;
    conflictKind: ConsolidationConflictKind;
    changeKind: ConsolidationChangeKind;
    topicKey: string;
    targetPath: string;
    existingLesson: string | null;
    competingProposals: readonly CompetingProposalSummary[];
  }[];
  deduplicatedCount: number;
  approvalMarker: string;
}): string {
  const scopeLabel = input.scope === 'project' ? `project ${input.projectKey}` : 'global';
  const lines: string[] = [
    `## Memory Consolidation (${scopeLabel})`,
    '',
    `- Trigger: \`${input.triggerKind}\``,
    `- Batch ID: \`${input.batchId}\``,
    `- Proposed changes: ${input.changes.length}`,
    `- Deduplicated proposals: ${input.deduplicatedCount}`,
    `- Conflicts surfaced: ${input.conflicts.length}`,
    `- Approval marker: \`${input.approvalMarker}\``,
    '',
  ];

  if (input.changes.length > 0) {
    lines.push('### Proposed memory, rule, and skill changes', '');
    for (const change of input.changes) {
      lines.push(
        `- **${change.changeKind}** \`${change.targetPath}\` (\`${change.action}\`, entry \`${change.entryId}\`): ${change.title} (${change.sourceProposalEventIds.length} proposal(s))`,
      );
    }
    lines.push('');
  }

  if (input.conflicts.length > 0) {
    lines.push('### Conflicts requiring explicit human resolution', '');
    for (const conflict of input.conflicts) {
      lines.push(
        `- Conflict \`${conflict.conflictId}\` (\`${conflict.conflictKind}\`) on **${conflict.changeKind}** \`${conflict.targetPath}\` (topic \`${conflict.topicKey}\`): ${conflict.competingProposals.length} competing proposal(s).`,
      );
      if (conflict.existingLesson) {
        lines.push(`  - Active memory: ${conflict.existingLesson}`);
      }
      for (const competing of conflict.competingProposals) {
        lines.push(`  - Proposal \`${competing.eventId}\` (${competing.jiraKey} Run ${competing.run}, source \`${competing.sourceKind}\`): ${competing.lesson}`);
      }
    }
    lines.push('');
  }

  const rendered = lines.join('\n');
  const MAX_BODY_CHARS = 48_000;
  if (rendered.length <= MAX_BODY_CHARS) return rendered;
  const suffix = '\n\n... (truncated to fit PR body limit; inspect GET /memory/consolidation/conflicts for full details)\n';
  return rendered.slice(0, MAX_BODY_CHARS - suffix.length) + suffix;
}

export function mergeManagedEntrySection(
  existingContent: string | null,
  entryId: string,
  entryContent: string,
): string {
  const startMarker = `<!-- pc-erwin:memory-entry:${entryId}:start -->`;
  const endMarker = `<!-- pc-erwin:memory-entry:${entryId}:end -->`;
  const wrapped = `${startMarker}\n${entryContent.trimEnd()}\n${endMarker}\n`;
  if (!existingContent || !existingContent.trim()) {
    return wrapped;
  }
  const startIdx = existingContent.indexOf(startMarker);
  const endIdx = existingContent.indexOf(endMarker);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existingContent.slice(0, startIdx);
    const after = existingContent.slice(endIdx + endMarker.length).replace(/^\n/, '');
    return `${before}${wrapped}${after}`;
  }
  const separator = existingContent.endsWith('\n\n')
    ? ''
    : (existingContent.endsWith('\n') ? '\n' : '\n\n');
  return `${existingContent}${separator}${wrapped}`;
}
