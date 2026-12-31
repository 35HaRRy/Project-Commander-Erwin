import { createHash } from 'node:crypto';
import type { AuthProvider } from './auth';
import { configuredPublicOrigin } from './public-origin';

export interface GitHubOAuthProviderConfig {
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  userUrl: string;
  emailsUrl: string;
}

export interface GoogleOAuthProviderConfig {
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  userInfoUrl: string;
}

export interface OAuthConfig {
  publicOrigin: string;
  github?: GitHubOAuthProviderConfig;
  google?: GoogleOAuthProviderConfig;
}

export interface VerifiedOAuthIdentity {
  providerUserId: string;
  email: string;
  verifiedEmails?: string[];
  login?: string;
  displayName?: string;
}

export type OAuthCodeExchanger = (input: {
  provider: AuthProvider;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  config: OAuthConfig;
}) => Promise<VerifiedOAuthIdentity>;

function pkceChallenge(codeVerifier: string): string {
  return createHash('sha256').update(codeVerifier, 'utf8').digest('base64url');
}

export function oauthConfigFromEnv(env: NodeJS.ProcessEnv): OAuthConfig {
  const publicOrigin = configuredPublicOrigin(env.PC_ERWIN_PUBLIC_API_URL, env.ERWIN_DEPLOYMENT_MODE?.trim().toLowerCase() === 'production');
  const config: OAuthConfig = { publicOrigin };
  if (env.GITHUB_OAUTH_CLIENT_ID && env.GITHUB_OAUTH_CLIENT_SECRET) {
    config.github = {
      clientId: env.GITHUB_OAUTH_CLIENT_ID.trim(),
      clientSecret: env.GITHUB_OAUTH_CLIENT_SECRET.trim(),
      authorizeUrl: env.GITHUB_OAUTH_AUTHORIZE_URL?.trim() || 'https://github.com/login/oauth/authorize',
      tokenUrl: env.GITHUB_OAUTH_TOKEN_URL?.trim() || 'https://github.com/login/oauth/access_token',
      userUrl: env.GITHUB_OAUTH_USER_URL?.trim() || 'https://api.github.com/user',
      emailsUrl: env.GITHUB_OAUTH_EMAILS_URL?.trim() || 'https://api.github.com/user/emails',
    };
  }
  if (env.GOOGLE_OAUTH_CLIENT_ID && env.GOOGLE_OAUTH_CLIENT_SECRET) {
    config.google = {
      clientId: env.GOOGLE_OAUTH_CLIENT_ID.trim(),
      clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET.trim(),
      authorizeUrl: env.GOOGLE_OAUTH_AUTHORIZE_URL?.trim() || 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: env.GOOGLE_OAUTH_TOKEN_URL?.trim() || 'https://oauth2.googleapis.com/token',
      userInfoUrl: env.GOOGLE_OAUTH_USERINFO_URL?.trim() || 'https://openidconnect.googleapis.com/v1/userinfo',
    };
  }
  return config;
}

export function callbackUri(config: OAuthConfig, provider: AuthProvider): string {
  return `${config.publicOrigin}/api/auth/callback/${provider}`;
}

export function buildAuthorizeUrl(input: {
  provider: AuthProvider;
  state: string;
  codeVerifier: string;
  config: OAuthConfig;
  reauth?: boolean;
}): string {
  const redirectUri = callbackUri(input.config, input.provider);
  const challenge = pkceChallenge(input.codeVerifier);

  if (input.provider === 'github') {
    if (!input.config.github) throw new Error('GitHub OAuth is not configured');
    const url = new URL(input.config.github.authorizeUrl);
    url.searchParams.set('client_id', input.config.github.clientId);
    url.searchParams.set('redirect_uri', redirectUri);
    url.searchParams.set('scope', 'read:user user:email');
    url.searchParams.set('state', input.state);
    url.searchParams.set('code_challenge', challenge);
    url.searchParams.set('code_challenge_method', 'S256');
    if (input.reauth) url.searchParams.set('prompt', 'login');
    return url.href;
  }

  if (!input.config.google) throw new Error('Google OAuth is not configured');
  const url = new URL(input.config.google.authorizeUrl);
  url.searchParams.set('client_id', input.config.google.clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('state', input.state);
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  if (input.reauth) url.searchParams.set('prompt', 'login');
  return url.href;
}

export const defaultExchangeOAuthCode: OAuthCodeExchanger = async ({
  provider,
  code,
  codeVerifier,
  redirectUri,
  config,
}) => {
  if (provider === 'github') {
    const gh = config.github;
    if (!gh) throw new Error('GitHub OAuth is not configured');
    const tokenResp = await fetch(gh.tokenUrl, {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
      headers: {
        accept: 'application/json',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        client_id: gh.clientId,
        client_secret: gh.clientSecret,
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      }),
    });
    if (!tokenResp.ok) throw new Error(`GitHub token exchange failed (${tokenResp.status})`);
    const tokenJson = await tokenResp.json() as { access_token?: string; error?: string };
    if (!tokenJson.access_token) throw new Error('GitHub OAuth did not return an access token');

    const userResp = await fetch(gh.userUrl, {
      signal: AbortSignal.timeout(10_000),
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${tokenJson.access_token}`,
        'user-agent': 'project-commander-erwin',
      },
    });
    if (!userResp.ok) throw new Error(`GitHub user lookup failed (${userResp.status})`);
    const userJson = await userResp.json() as { id?: number | string; login?: string; name?: string; email?: string };
    if (userJson.id === undefined || userJson.id === null) {
      throw new Error('GitHub user response is missing an id');
    }

    const emailsResp = await fetch(gh.emailsUrl, {
      signal: AbortSignal.timeout(10_000),
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${tokenJson.access_token}`,
        'user-agent': 'project-commander-erwin',
      },
    });
    let verifiedEmail: string | null = null;
    const verifiedEmails: string[] = [];
    if (emailsResp.ok) {
      const emails = await emailsResp.json() as Array<{ email?: string; primary?: boolean; verified?: boolean }>;
      const sorted = [
        ...emails.filter((entry) => entry.primary && entry.verified && typeof entry.email === 'string'),
        ...emails.filter((entry) => !entry.primary && entry.verified && typeof entry.email === 'string'),
      ];
      for (const entry of sorted) {
        const normalized = entry.email?.trim().toLowerCase();
        if (normalized && !verifiedEmails.includes(normalized)) {
          verifiedEmails.push(normalized);
        }
      }
      verifiedEmail = verifiedEmails[0] ?? null;
    }
    if (!verifiedEmail) {
      throw new Error('GitHub account does not have a verified email address');
    }
    return {
      providerUserId: String(userJson.id),
      email: verifiedEmail,
      verifiedEmails,
      login: typeof userJson.login === 'string' ? userJson.login : undefined,
      displayName: typeof userJson.name === 'string' && userJson.name.trim() ? userJson.name.trim() : userJson.login,
    };
  }

  const google = config.google;
  if (!google) throw new Error('Google OAuth is not configured');
  const tokenResp = await fetch(google.tokenUrl, {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      client_id: google.clientId,
      client_secret: google.clientSecret,
      code,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code_verifier: codeVerifier,
    }),
  });
  if (!tokenResp.ok) throw new Error(`Google token exchange failed (${tokenResp.status})`);
  const tokenJson = await tokenResp.json() as { access_token?: string };
  if (!tokenJson.access_token) throw new Error('Google OAuth did not return an access token');

  const userResp = await fetch(google.userInfoUrl, {
    signal: AbortSignal.timeout(10_000),
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${tokenJson.access_token}`,
    },
  });
  if (!userResp.ok) throw new Error(`Google userinfo lookup failed (${userResp.status})`);
  const userJson = await userResp.json() as { sub?: string; email?: string; email_verified?: boolean; name?: string };
  if (!userJson.sub || !userJson.email || userJson.email_verified !== true) {
    throw new Error('Google account must have a verified email address');
  }
  const normalizedGoogleEmail = userJson.email.trim().toLowerCase();
  return {
    providerUserId: userJson.sub,
    email: normalizedGoogleEmail,
    verifiedEmails: [normalizedGoogleEmail],
    displayName: typeof userJson.name === 'string' && userJson.name.trim() ? userJson.name.trim() : userJson.email,
  };
};
