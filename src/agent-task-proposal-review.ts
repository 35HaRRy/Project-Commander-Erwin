import type { AgentTaskProposalInput } from './contracts';

export function reviewFollowUpProposals(review: {
  target?: { url?: string | null } | null;
  rounds?: readonly {
    round: number;
    review: { findings: readonly { severity: string; location: { path: string; line?: number }; detail: string }[] };
  }[];
}): AgentTaskProposalInput[] {
  const proposals: AgentTaskProposalInput[] = [];
  for (const round of review.rounds ?? []) {
    for (const finding of round.review.findings) {
      if (!['minor', 'note'].includes(finding.severity)) continue;
      const location = `${finding.location.path}${finding.location.line ? `:${finding.location.line}` : ''}`;
      const title = finding.detail.split(/[.!?\n]/, 1)[0]?.trim().slice(0, 180) || `Review follow-up in ${location}`;
      proposals.push({
        kind: 'review-follow-up',
        title,
        summary: `Independent review round ${round.round} non-blocking finding at ${location}: ${finding.detail}`,
        ...(review.target?.url ? { evidenceUrl: review.target.url } : {}),
        sourceStep: 'independent-review',
      });
    }
  }
  return proposals;
}
