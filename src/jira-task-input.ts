import type { SimulatedTaskInput } from './contracts';

interface AdfNode {
  type?: unknown;
  text?: unknown;
  content?: unknown;
}

export interface JiraTaskIssueLike {
  key?: string;
  fields?: {
    summary?: unknown;
    description?: unknown;
    labels?: unknown;
  };
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function renderAdfInline(node: AdfNode): string {
  if (typeof node.text === 'string') return node.text;
  if (node.type === 'hardBreak') return '\n';
  if (!Array.isArray(node.content)) return '';
  return node.content.map((child) => (child && typeof child === 'object' ? renderAdfInline(child as AdfNode) : '')).join('');
}

function renderAdfNode(node: AdfNode): string[] {
  const type = typeof node.type === 'string' ? node.type : '';
  const children = Array.isArray(node.content)
    ? node.content.filter((child): child is AdfNode => Boolean(child && typeof child === 'object'))
    : [];

  if (type === 'doc') {
    return children.flatMap((child) => renderAdfNode(child));
  }
  if (type === 'heading') {
    const text = renderAdfInline(node).trim();
    return text ? [`## ${text}`] : [];
  }
  if (type === 'paragraph') {
    const text = renderAdfInline(node).trim();
    return text ? [text] : [];
  }
  if (type === 'bulletList' || type === 'orderedList' || type === 'taskList') {
    return children.flatMap((child) => renderAdfNode(child));
  }
  if (type === 'listItem' || type === 'taskItem') {
    const text = children.map((child) => renderAdfInline(child).trim()).filter(Boolean).join(' ').trim();
    return text ? [`- ${text}`] : [];
  }
  const inline = renderAdfInline(node).trim();
  return inline ? [inline] : [];
}

export function descriptionToText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object') {
    return renderAdfNode(value as AdfNode).join('\n').trim();
  }
  return '';
}

export function extractAcceptanceCriteria(description: string): string[] {
  if (!description) return [];
  const lines = description.split(/\r?\n/);
  const criteria: string[] = [];
  let inCriteriaSection = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const headingMatch = line.match(/^#{1,6}\s*(.+)$/);
    const plainHeading = headingMatch ? headingMatch[1].trim() : line.replace(/:$/, '').trim();
    if (/^acceptance\s+criteria$/i.test(plainHeading)) {
      inCriteriaSection = true;
      continue;
    }
    if (headingMatch && inCriteriaSection) {
      break;
    }
    if (!inCriteriaSection) continue;
    const bulletMatch = line.match(/^(?:[-*+]|\d+\.)\s+(?:\[[ xX]\]\s+)?(.+)$/);
    if (bulletMatch?.[1]) {
      criteria.push(bulletMatch[1].trim());
    }
  }
  return criteria;
}

export function extractJiraTaskInput(issue: JiraTaskIssueLike | null | undefined): SimulatedTaskInput | undefined {
  const title = asNonEmptyString(issue?.fields?.summary);
  if (!title) return undefined;
  const description = descriptionToText(issue?.fields?.description);
  const acceptanceCriteria = extractAcceptanceCriteria(description);
  const labels = Array.isArray(issue?.fields?.labels)
    ? issue.fields.labels.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim())
    : [];

  return {
    title,
    description,
    acceptanceCriteria,
    labels,
  };
}

export function isValidJiraPilotBaseUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return false;
    if (url.pathname !== '/' && url.pathname !== '') return false;
    const host = url.hostname.toLowerCase();
    if (url.protocol === 'https:') {
      return host.endsWith('.atlassian.net') && host.length > '.atlassian.net'.length;
    }
    if (url.protocol === 'http:') {
      return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
    }
    return false;
  } catch {
    return false;
  }
}
