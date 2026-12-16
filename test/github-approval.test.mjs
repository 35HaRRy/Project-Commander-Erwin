import assert from 'node:assert/strict';
import { test } from 'node:test';

const pullRequest = {
  url: 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/73',
  number: 73,
};

function verifierWith({ author = 'change-author', head = 'head-sha', reviews = [], body = '', artifact = null }) {
  return import('../dist/github-approval.js').then(({ githubPullRequestApprovalVerifier }) => githubPullRequestApprovalVerifier({
    apiUrl: 'https://github.example.test/api',
    token: 'token',
    repository: '35HaRRy/Project-Commander-Erwin',
    now: () => new Date('2026-12-15T13:00:00.000Z'),
    fetchImpl: async (url) => {
      if (String(url).endsWith('/reviews?per_page=100')) {
        return new Response(JSON.stringify(reviews), { status: 200 });
      }
      if (String(url).includes('/contents/')) {
        if (!artifact) return new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
        return new Response(JSON.stringify({
          type: 'file',
          encoding: 'base64',
          content: Buffer.from(JSON.stringify(artifact), 'utf8').toString('base64'),
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        user: { login: author },
        head: { sha: head },
        body,
      }), { status: 200 });
    },
  }));
}

const approvedReview = {
  id: 901,
  state: 'APPROVED',
  commit_id: 'head-sha',
  submitted_at: '2026-12-15T12:00:00.000Z',
  user: { login: 'erwin-owner', type: 'User' },
  html_url: 'https://github.com/35HaRRy/Project-Commander-Erwin/pull/73#pullrequestreview-901',
};

test('GitHub approval verification accepts only a current-head approval by the claimed reviewer', async () => {
  const verifier = await verifierWith({ reviews: [approvedReview] });
  const result = await verifier.verify({
    pullRequest,
    approvedBy: 'erwin-owner',
    approvedAt: '2026-12-15T12:00:00.000Z',
  });
  assert.equal(result.status, 'verified', JSON.stringify(result));
  assert.equal(result.evidence.reviewId, 901);
  assert.equal(result.evidence.headSha, 'head-sha');
  assert.equal(result.evidence.reviewerLogin, 'erwin-owner');
});

test('GitHub approval verification rejects self-approval, stale-head approval and timestamp substitution', async () => {
  const self = await (await verifierWith({ author: 'erwin-owner', reviews: [approvedReview] })).verify({
    pullRequest,
    approvedBy: 'erwin-owner',
    approvedAt: '2026-12-15T12:00:00.000Z',
  });
  assert.equal(self.status, 'unverified');
  assert.equal(self.code, 'pull-request-self-approval');

  const stale = await (await verifierWith({
    head: 'new-head',
    reviews: [approvedReview],
  })).verify({
    pullRequest,
    approvedBy: 'erwin-owner',
    approvedAt: '2026-12-15T12:00:00.000Z',
  });
  assert.equal(stale.status, 'unverified');
  assert.equal(stale.code, 'pull-request-approval-not-found');

  const wrongTime = await (await verifierWith({ reviews: [approvedReview] })).verify({
    pullRequest,
    approvedBy: 'erwin-owner',
    approvedAt: '2026-12-15T12:00:01.000Z',
  });
  assert.equal(wrongTime.status, 'unverified');
  assert.equal(wrongTime.code, 'pull-request-approval-time-mismatch');

  const botReview = {
    ...approvedReview,
    user: { login: 'erwin-owner', type: 'Bot' },
  };
  const bot = await (await verifierWith({ reviews: [botReview] })).verify({
    pullRequest,
    approvedBy: 'erwin-owner',
    approvedAt: '2026-12-15T12:00:00.000Z',
  });
  assert.equal(bot.status, 'unverified');
  assert.equal(bot.code, 'pull-request-approval-not-found');
});

test('GitHub approval verification requires the assignment approval artifact in the reviewed head', async () => {
  const requiredApprovalArtifact = {
    path: '.pc-erwin/agent-assignments/version-id.json',
    content: JSON.stringify({ approvalMarker: 'agent-assignment-sha256:abc123' }),
    approvalMarker: 'agent-assignment-sha256:abc123',
  };
  const verifier = await verifierWith({
    reviews: [approvedReview],
    artifact: { approvalMarker: 'agent-assignment-sha256:abc123' },
  });
  const verified = await verifier.verify({
    pullRequest,
    approvedBy: 'erwin-owner',
    approvedAt: '2026-12-15T12:00:00.000Z',
    requiredApprovalArtifact,
  });
  assert.equal(verified.status, 'verified', JSON.stringify(verified));
  assert.equal(verified.evidence.changeMarker, 'agent-assignment-sha256:abc123');
  assert.equal(verified.evidence.approvalArtifactPath, requiredApprovalArtifact.path);

  const missing = await verifier.verify({
    pullRequest,
    approvedBy: 'erwin-owner',
    approvedAt: '2026-12-15T12:00:00.000Z',
    requiredApprovalArtifact: {
      ...requiredApprovalArtifact,
      approvalMarker: 'agent-assignment-sha256:different',
    },
  });
  assert.equal(missing.status, 'unverified');
  assert.equal(missing.code, 'pull-request-approval-artifact-mismatch');

  const absentArtifact = await (await verifierWith({ reviews: [approvedReview] })).verify({
    pullRequest,
    approvedBy: 'erwin-owner',
    approvedAt: '2026-12-15T12:00:00.000Z',
    requiredApprovalArtifact,
  });
  assert.equal(absentArtifact.status, 'unverified');
  assert.equal(absentArtifact.code, 'github-approval-artifact-unavailable');
});

test('GitHub approval verification rejects caller-selected repositories', async () => {
  const verifier = await verifierWith({ reviews: [approvedReview] });
  const result = await verifier.verify({
    pullRequest: { url: 'https://github.com/attacker/other-repo/pull/73', number: 73 },
    approvedBy: 'erwin-owner',
    approvedAt: '2026-12-15T12:00:00.000Z',
  });
  assert.equal(result.status, 'unverified');
  assert.equal(result.code, 'pull-request-repository-mismatch');

  const { githubPullRequestApprovalVerifier } = await import('../dist/github-approval.js');
  const missing = await githubPullRequestApprovalVerifier({ token: 'token' }).verify({
    pullRequest,
    approvedBy: 'erwin-owner',
    approvedAt: '2026-12-15T12:00:00.000Z',
  });
  assert.equal(missing.status, 'unverified');
  assert.equal(missing.code, 'github-repository-missing');
});

test('GitHub approval verification fails closed without a token', async () => {
  const { githubPullRequestApprovalVerifier } = await import('../dist/github-approval.js');
  const result = await githubPullRequestApprovalVerifier({ token: '' }).verify({
    pullRequest,
    approvedBy: 'erwin-owner',
    approvedAt: '2026-12-15T12:00:00.000Z',
  });
  assert.equal(result.status, 'unverified');
  assert.equal(result.code, 'github-token-missing');
});
