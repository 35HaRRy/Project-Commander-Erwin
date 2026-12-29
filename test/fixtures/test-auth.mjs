export const TEST_SERVICE_TOKEN = process.env.ERWIN_TEST_SERVICE_TOKEN || 'local-erwin-service-token';

export function testAuthHeaders(extra = {}) {
  return {
    authorization: `Bearer ${TEST_SERVICE_TOKEN}`,
    ...extra,
  };
}

export function installTestServiceAuth() {
  const originalFetch = globalThis.fetch;
  if (originalFetch.__erwinTestAuthInstalled) return;
  const wrapped = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const isErwinApi = /^http:\/\/(127\.0\.0\.1|localhost):(3000|3106)(\/|$)/.test(url);
    if (!isErwinApi) return originalFetch(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has('authorization') && !headers.has('cookie') && !headers.has('x-erwin-no-auth')) {
      headers.set('authorization', `Bearer ${TEST_SERVICE_TOKEN}`);
    }
    headers.delete('x-erwin-no-auth');
    return originalFetch(input, { ...init, headers });
  };
  wrapped.__erwinTestAuthInstalled = true;
  globalThis.fetch = wrapped;
}
