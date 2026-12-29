import type { SimulatedTaskInput } from './contracts';

interface AdfNode {
  type?: unknown;
  text?: unknown;
  content?: unknown;
  marks?: unknown;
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

function renderAdfMarks(text: string, marks: unknown): string {
  if (!Array.isArray(marks)) return text;
  const fence = text.includes('`') ? '``' : '`';
  let rendered = marks.some((mark) => mark?.type === 'code') && text.trim() ? `${fence}${text}${fence}` : text;
  const link = marks.find((mark) => mark?.type === 'link');
  if (typeof link?.attrs?.href === 'string' && link.attrs.href !== text) rendered = `[${rendered}](${link.attrs.href})`;
  return marks.some((mark) => mark?.type === 'strike') ? `~~${rendered}~~` : rendered;
}

function renderAdfInline(node: AdfNode): string {
  if (typeof node.text === 'string') return renderAdfMarks(node.text, node.marks);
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
  if (type === 'codeBlock') {
    const text = renderAdfInline(node);
    return text.trim() ? ['```\n' + text + '\n```'] : [];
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

function plainInlineText(line: string): string {
  // Code literals are set aside so that neither markup removal nor whitespace collapsing alters them.
  const literals: string[] = [];
  const setAside = (_match: string, ...groups: string[]) => `\uE000${literals.push(groups[1]) - 1}\uE001`;
  return line
    .replace(/(`+)(.+?)\1/g, setAside)
    .replace(/(\{\{)(.+?)\}\}/g, setAside)
    .replace(/\\([\\`*_{}[\]()#+.!~-])/g, '$1')
    .replace(/\[([^\]|]+)\]\(([^)\s]+)\)/g, '$1 ($2)')
    .replace(/\[([^\]|]+)\|([^\]\s]+)\]/g, '$1 ($2)')
    .replace(/(^|[^\w*])(\*{1,3})(?=\S)(.+?)(?<=\S)\2(?=$|[^\w*])/g, '$1$3')
    .replace(/(^|[^\w])(_{1,3})(?=\S)(.+?)(?<=\S)\2(?=$|[^\w])/g, '$1$3')
    .replace(/\s+/g, ' ').trim()
    .replace(/\uE000(\d+)\uE001/g, (match, index) => literals[Number(index)] ?? match);
}

/** Reduces Markdown, Jira wiki markup and rendered ADF to text whose changes alter meaning. Code keeps its indentation. */
export function normalizedDescription(value: string): string {
  const prose: string[] = [];
  let openFence = '';
  for (const line of value.normalize('NFC').replace(/\r\n?|[\u2028\u2029]/g, '\n').replace(/\u00a0/g, ' ').split('\n')) {
    const fence = /^\s*(?:(`{3,})[^`]*|(~{3,}).*|(\{(?:code|noformat))(?::[^}]*)?\}\s*)$/.exec(line);
    const marker = fence?.[1] ?? fence?.[2] ?? fence?.[3];
    // A block closes only with its own kind of fence, at least as long as the one that opened it.
    if (marker && (!openFence || marker.startsWith(openFence))) {
      openFence = openFence ? '' : marker;
      continue;
    }
    if (openFence) {
      prose.push(`\n${line.trimEnd()}\n`);
      continue;
    }
    if (/^\s*(?:=+|-{3,}|\*{3,}|_{3,})\s*$/.test(line)) continue;
    const text = line
      .replace(/^\s*(?:>\s?)*\s*/, '')
      .replace(/^(?:h[1-6]\.|[-*+•#]+|\d+[.)])\s+/, '');
    prose.push(plainInlineText(text));
  }
  return prose.filter(Boolean).join(' ').trim();
}

export function sameDescriptionMeaning(left: string, right: string): boolean {
  return normalizedDescription(left) === normalizedDescription(right);
}

export function extractAcceptanceCriteria(description: string): string[] {
  if (!description) return [];
  const lines = description.split(/\r?\n/);
  const criteria: string[] = [];
  let inCriteriaSection = false;
  let openFence = '';

  for (const rawLine of lines) {
    const fence = /^\s*(?:(`{3,})[^`]*|(~{3,}).*|(\{(?:code|noformat))(?::[^}]*)?\}\s*)$/.exec(rawLine);
    const marker = fence?.[1] ?? fence?.[2] ?? fence?.[3];
    if (marker && (!openFence || marker.startsWith(openFence))) {
      openFence = openFence ? '' : marker;
      continue;
    }
    if (openFence) continue;
    const line = rawLine.trim();
    if (!line) continue;
    const headingMatch = line.match(/^(?:#{1,6}|h[1-6]\.)\s*(.+)$/i);
    const isBullet = /^(?:[-*+]|\d+\.)\s+/.test(line);
    const isLabelHeading = !isBullet && /^(?:\*\*[^*]+\*\*:?|__[^_]+__:?|[^:]+:)$/.test(line);
    const plainHeading = plainInlineText(headingMatch ? headingMatch[1] : line).replace(/:$/, '').trim();
    if (!isBullet && /^acceptance\s+criteria$/i.test(plainHeading)) {
      inCriteriaSection = true;
      continue;
    }
    if ((headingMatch || isLabelHeading) && inCriteriaSection) {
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
