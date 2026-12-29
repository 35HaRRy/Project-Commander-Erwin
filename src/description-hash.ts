import { createHash } from 'node:crypto';
import { normalizedDescription } from './jira-task-input';

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function descriptionSha256(description: string): string {
  return sha256(normalizedDescription(description));
}

/** Runs started before hashes ignored formatting stored a hash of the raw text. */
export function matchesDescriptionSha256(description: string, known: string): boolean {
  return known === descriptionSha256(description) || known === sha256(description)
    || known === sha256(description.replace(/(`+)(.+?)\1/g, '$2'));
}
