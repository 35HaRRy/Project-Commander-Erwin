import type { PullRequestEvidence } from './agent-assignment-store.js';

export interface PullRequestApprovalVerificationEvidence {
  verifiedAt: string;
  repository: string;
  number: number;
  headSha: string;
  reviewId: number;
  reviewUrl: string | null;
  reviewerLogin: string;
  submittedAt: string;
  state: 'APPROVED';
  commitId: string;
  changeMarker?: string;
  approvalArtifactPath?: string;
}

export type PullRequestApprovalVerification =
  | { status: 'verified'; evidence: PullRequestApprovalVerificationEvidence }
  | { status: 'unverified'; code: string; detail: string };

export interface PullRequestApprovalVerifier {
  verify(input: {
    pullRequest: PullRequestEvidence;
    approvedBy: string;
    approvedAt: string;
    requiredApprovalArtifact?: {
      path: string;
      content: string;
      approvalMarker: string;
    };
  }): Promise<PullRequestApprovalVerification>;
}

type FetchLike = typeof fetch;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function isoText(value: unknown): string | null {
  const date = text(value);
  if (!date || !Number.isFinite(Date.parse(date))) return null;
  return new Date(date).toISOString();
}

function unverified(code: string, detail: string): PullRequestApprovalVerification {
  return { status: 'unverified', code, detail };
}

export function githubPullRequestApprovalVerifier(options: {
  apiUrl?: string;
  token?: string;
  repository?: string;
  fetchImpl?: FetchLike;
  now?: () => Date;
}): PullRequestApprovalVerifier {
  const apiUrl = (options.apiUrl?.trim() || 'https://api.github.com').replace(/\/+$/, '');
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => new Date());
  return {
    async verify(input) {
      if (!options.token?.trim()) {
        return unverified('github-token-missing', 'GitHub approval verification requires a configured GitHub token.');
      }
      let owner: string;
      let repo: string;
      try {
        const url = new URL(input.pullRequest.url);
        const parts = url.pathname.split('/').filter(Boolean);
        if (parts.length !== 4 || parts[2] !== 'pull') throw new Error('invalid pull request path');
        [owner, repo] = parts;
      } catch {
        return unverified('pull-request-url-invalid', 'The pull request URL does not identify a GitHub repository pull request.');
      }
      const repository = `${owner}/${repo}`;
      const expectedRepository = options.repository?.trim().toLowerCase();
      if (!expectedRepository) {
        return unverified('github-repository-missing', 'GitHub approval verification requires a configured approval repository.');
      }
      if (repository.toLowerCase() !== expectedRepository) {
        return unverified('pull-request-repository-mismatch', `The pull request repository ${repository} is not the configured approval repository ${options.repository}.`);
      }
      const base = `${apiUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${input.pullRequest.number}`;
      const headers = {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        authorization: `Bearer ${options.token.trim()}`,
      };
      let pull: unknown;
      let reviews: unknown;
      let approvalArtifact: unknown;
      try {
        const pullResponse = await fetchImpl(base, { headers });
        if (!pullResponse.ok) {
          return unverified('github-pull-request-unavailable', `GitHub returned HTTP ${pullResponse.status} for the pull request.`);
        }
        pull = await pullResponse.json();
        const reviewsResponse = await fetchImpl(`${base}/reviews?per_page=100`, { headers });
        if (!reviewsResponse.ok) {
          return unverified('github-reviews-unavailable', `GitHub returned HTTP ${reviewsResponse.status} for pull request reviews.`);
        }
        reviews = await reviewsResponse.json();
      } catch {
        return unverified('github-verification-unavailable', 'GitHub approval verification could not reach the configured GitHub API.');
      }
      if (!isObject(pull)) return unverified('github-pull-request-invalid', 'GitHub returned an invalid pull request response.');
      const headSha = isObject(pull.head) ? text(pull.head.sha) : null;
      const authorLogin = isObject(pull.user) ? text(pull.user.login) : null;
      if (!headSha || !authorLogin) {
        return unverified('github-pull-request-invalid', 'GitHub pull request evidence is missing its author or head SHA.');
      }
      if (input.requiredApprovalArtifact) {
        const encodedPath = input.requiredApprovalArtifact.path.split('/').map(encodeURIComponent).join('/');
        const artifactUrl = `${apiUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}?ref=${encodeURIComponent(headSha)}`;
        try {
          const artifactResponse = await fetchImpl(artifactUrl, { headers });
          if (!artifactResponse.ok) {
            return unverified('github-approval-artifact-unavailable', `GitHub returned HTTP ${artifactResponse.status} for the assignment approval artifact.`);
          }
          approvalArtifact = await artifactResponse.json();
        } catch {
          return unverified('github-verification-unavailable', 'GitHub approval verification could not reach the configured GitHub API.');
        }
        if (!isObject(approvalArtifact) || text(approvalArtifact.type) !== 'file' || !text(approvalArtifact.content)) {
          return unverified('github-approval-artifact-invalid', 'GitHub returned an invalid assignment approval artifact response.');
        }
        let artifactJson: unknown;
        let artifactText = '';
        try {
          artifactText = Buffer.from((approvalArtifact.content as string).replace(/\s/g, ''), 'base64').toString('utf8');
          artifactJson = JSON.parse(artifactText);
        } catch {
          return unverified('pull-request-approval-artifact-invalid', 'The assignment approval artifact is not valid JSON content.');
        }
        if (artifactText !== input.requiredApprovalArtifact.content) {
          return unverified('pull-request-approval-artifact-mismatch', 'The reviewed pull request head does not contain the exact assignment approval artifact.');
        }
        if (!isObject(artifactJson) || artifactJson.approvalMarker !== input.requiredApprovalArtifact.approvalMarker) {
          return unverified('pull-request-approval-artifact-mismatch', 'The reviewed pull request head does not contain the required assignment approval artifact.');
        }
      }
      if (authorLogin.toLowerCase() === input.approvedBy.toLowerCase()) {
        return unverified('pull-request-self-approval', 'The pull request author cannot satisfy the human approval requirement.');
      }
      if (!Array.isArray(reviews)) {
        return unverified('github-reviews-invalid', 'GitHub returned an invalid pull request review response.');
      }
      const matching = reviews.filter(isObject).filter((review) => {
        const reviewer = isObject(review.user) ? text(review.user.login) : null;
        const reviewerType = isObject(review.user) ? text(review.user.type) : null;
        return review.state === 'APPROVED'
          && reviewerType === 'User'
          && reviewer?.toLowerCase() === input.approvedBy.toLowerCase()
          && review.commit_id === headSha
          && typeof review.id === 'number'
          && isoText(review.submitted_at) !== null;
      }).map((review) => ({
        id: review.id as number,
        reviewerLogin: (isObject(review.user) ? text(review.user.login) : null) as string,
        submittedAt: isoText(review.submitted_at) as string,
        reviewUrl: text(review.html_url),
      })).sort((left, right) => right.submittedAt.localeCompare(left.submittedAt));
      const review = matching[0];
      if (!review) {
        return unverified(
          'pull-request-approval-not-found',
          `No current-head GitHub APPROVED review by ${input.approvedBy} was found for ${repository}#${input.pullRequest.number}.`,
        );
      }
      if (isoText(input.approvedAt) !== review.submittedAt) {
        return unverified('pull-request-approval-time-mismatch', 'The submitted approval timestamp does not match the GitHub review timestamp.');
      }
      return {
        status: 'verified',
        evidence: {
          verifiedAt: now().toISOString(),
          repository,
          number: input.pullRequest.number,
          headSha,
          reviewId: review.id,
          reviewUrl: review.reviewUrl,
          reviewerLogin: review.reviewerLogin,
          submittedAt: review.submittedAt,
          state: 'APPROVED',
          commitId: headSha,
          ...(input.requiredApprovalArtifact ? {
            changeMarker: input.requiredApprovalArtifact.approvalMarker,
            approvalArtifactPath: input.requiredApprovalArtifact.path,
          } : {}),
        },
      };
    },
  };
}

export function githubApprovalVerifierFromEnv(env: NodeJS.ProcessEnv = process.env): PullRequestApprovalVerifier {
  return githubPullRequestApprovalVerifier({
    apiUrl: env.AGENT_ASSIGNMENT_GITHUB_API_URL ?? env.GITHUB_API_URL,
    token: env.AGENT_ASSIGNMENT_GITHUB_TOKEN ?? env.GH_TOKEN ?? env.GITHUB_TOKEN,
    repository: env.AGENT_ASSIGNMENT_GITHUB_REPOSITORY ?? env.GITHUB_REPOSITORY,
  });
}
