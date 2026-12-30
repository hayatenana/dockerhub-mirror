import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SOURCE = readFileSync(path.join(TEST_DIR, '..', 'public', '_worker.js'), 'utf8');
const ORIGIN = 'https://mirror.example.com';
const AUTH_PREFIX = 'https://auth.docker.io/token?';
const REGISTRY_PREFIX = 'https://registry-1.docker.io/';
let moduleCounter = 0;

async function loadWorker() {
  moduleCounter += 1;
  const code = `${WORKER_SOURCE}\n// test-instance-${moduleCounter}\n`;
  const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  const mod = await import(url);
  return mod.default;
}

function installMockFetch(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = String(init.method || (input && input.method) || 'GET').toUpperCase();
    const headers = new Headers(init.headers || (input && input.headers) || undefined);
    const call = { url, method, headers };
    calls.push(call);
    return handler(call);
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function request(worker, pathname, init = {}, env = {}) {
  return worker.fetch(new Request(`${ORIGIN}${pathname}`, init), env, {});
}

function headerDump(headers) {
  return [...headers.entries()].map(([key, value]) => `${key}: ${value}`).join('\n');
}

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('home, healthz, v2 ping, placeholder token, and 404', async () => {
  const worker = await loadWorker();
  const mock = installMockFetch(async () => { throw new Error('offline route touched upstream'); });
  try {
    const home = await request(worker, '/');
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-type'), /text\/html/);
    assert.equal(home.headers.get('access-control-allow-origin'), '*');
    const html = await home.text();
    assert.ok(html.includes('mirror.example.com'));
    assert.ok(html.includes('docker pull mirror.example.com/nginx'));
    assert.ok(html.includes('/etc/docker/daemon.json'));
    assert.ok(html.includes('"registry-mirrors": ["https://mirror.example.com"]'));
    assert.ok(!/<script\b/i.test(html), 'home page must not contain scripts');
    assert.ok(!/<a\b/i.test(html), 'home page must not contain links');
    assert.ok(!/\b(?:src|href)\s*=/i.test(html), 'home page must not load external resources');
    assert.ok(!/https?:\/\/(?!mirror\.example\.com)/i.test(html), 'home page must not contain external URLs');

    const homeHead = await request(worker, '/', { method: 'HEAD' });
    assert.equal(homeHead.status, 200);
    assert.equal(await homeHead.text(), '');

    const health = await request(worker, '/healthz');
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(await health.json(), { ok: true, service: 'docker-pages-mirror' });

    for (const pingPath of ['/v2', '/v2/']) {
      const ping = await request(worker, pingPath);
      assert.equal(ping.status, 200);
      assert.equal(ping.headers.get('docker-distribution-api-version'), 'registry/2.0');
      assert.equal(ping.headers.get('access-control-allow-origin'), '*');
      await ping.text();
    }
    const pingHead = await request(worker, '/v2/', { method: 'HEAD' });
    assert.equal(pingHead.status, 200);
    assert.equal(pingHead.headers.get('docker-distribution-api-version'), 'registry/2.0');
    assert.equal(await pingHead.text(), '');

    for (const tokenPath of ['/token', '/v2/token', '/token?scope=repository%3Alibrary%2Fnginx%3Apull', '/v2/token?service=registry.docker.io']) {
      const tokenRes = await request(worker, tokenPath);
      assert.equal(tokenRes.status, 200);
      const body = await tokenRes.json();
      assert.equal(body.token, 'proxy');
      assert.equal(body.access_token, 'proxy');
      assert.equal(body.expires_in, 300);
      assert.ok(!Number.isNaN(Date.parse(body.issued_at)), 'issued_at must be an ISO timestamp');
      assert.ok(!JSON.stringify(body).includes('REAL_UPSTREAM_TOKEN'));
    }

    const missing = await request(worker, '/not-a-route');
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('access-control-allow-origin'), '*');
    assert.equal((await missing.json()).errors[0].code, 'NOT_FOUND');
    assert.equal(mock.calls.length, 0, 'public routes must not fetch upstream');
  } finally { mock.restore(); }
});

test('only GET and HEAD reach upstream; OPTIONS is preflight-only; others return 405', async () => {
  const worker = await loadWorker();
  const mock = installMockFetch(async () => { throw new Error('method should not reach upstream'); });
  try {
    const preflight = await request(worker, '/v2/nginx/manifests/latest', { method: 'OPTIONS' });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('allow'), 'GET, HEAD, OPTIONS');
    assert.equal(preflight.headers.get('access-control-allow-methods'), 'GET, HEAD, OPTIONS');
    assert.equal(preflight.headers.get('access-control-allow-origin'), '*');
    assert.equal(await preflight.text(), '');

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      for (const pathname of ['/v2/nginx/manifests/latest', '/token', '/_cdn/registry-1.docker.io/v2/']) {
        const res = await request(worker, pathname, { method });
        assert.equal(res.status, 405, `${method} ${pathname}`);
        assert.equal(res.headers.get('allow'), 'GET, HEAD, OPTIONS');
        assert.equal(res.headers.get('access-control-allow-origin'), '*');
        const body = await res.json();
        assert.equal(body.errors[0].code, 'METHOD_NOT_ALLOWED');
      }
    }
    assert.equal(mock.calls.length, 0, '405/OPTIONS must not trigger any upstream fetch');
  } finally { mock.restore(); }
});

test('single-segment official image gets library/, Bearer token, filtered headers, and cached token', async () => {
  const worker = await loadWorker();
  const manifestAccept = 'application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json';
  const realToken = 'REAL_UPSTREAM_TOKEN_alpha_123';
  const manifestBody = JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.docker.distribution.manifest.v2+json' });
  const registryAuthSeen = [];
  let authCalls = 0;
  const mock = installMockFetch(async (call) => {
    if (call.url.startsWith(AUTH_PREFIX)) {
      authCalls += 1;
      assert.equal(call.method, 'GET');
      assert.equal(call.headers.get('authorization'), null, 'anonymous flow must not send Basic auth');
      const params = new URL(call.url).searchParams;
      assert.equal(params.get('service'), 'registry.docker.io');
      assert.equal(params.get('scope'), 'repository:library/nginx:pull');
      return jsonResponse({ token: realToken, access_token: realToken, expires_in: 300 });
    }
    if (call.url === 'https://registry-1.docker.io/v2/library/nginx/manifests/latest') {
      registryAuthSeen.push(call.headers.get('authorization'));
      return new Response(manifestBody, {
        status: 200,
        headers: {
          'content-type': 'application/vnd.docker.distribution.manifest.v2+json',
          'content-length': String(Buffer.byteLength(manifestBody)),
          'docker-content-digest': 'sha256:1111111111111111111111111111111111111111111111111111111111111111',
          etag: '"manifest-etag"',
          link: '</v2/library/nginx/tags/list?n=10>; rel="next"',
          'docker-ratelimit-source': '203.0.113.55',
          'x-hop-secret': 'must-not-be-forwarded',
          connection: 'keep-alive',
        },
      });
    }
    throw new Error(`unexpected upstream fetch: ${call.url}`);
  });
  try {
    const res = await request(worker, '/v2/nginx/manifests/latest', {
      headers: {
        Accept: manifestAccept,
        'Accept-Encoding': 'gzip',
        'User-Agent': 'docker-test-agent/1.0',
        Authorization: 'Bearer CLIENT_TOKEN_MUST_NOT_LEAK',
        Cookie: 'session=CLIENT_COOKIE_MUST_NOT_LEAK',
        'X-Forwarded-For': '203.0.113.10',
      },
    });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), manifestBody);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.equal(res.headers.get('docker-content-digest'), 'sha256:1111111111111111111111111111111111111111111111111111111111111111');
    assert.equal(res.headers.get('etag'), '"manifest-etag"');
    assert.equal(res.headers.get('link'), '</v2/library/nginx/tags/list?n=10>; rel="next"');
    assert.equal(res.headers.get('docker-ratelimit-source'), null, 'ratelimit source must be stripped');
    assert.equal(res.headers.get('x-hop-secret'), null, 'hop-by-hop/unknown headers must be stripped');
    assert.equal(res.headers.get('connection'), null, 'hop-by-hop headers must be stripped');

    assert.equal(mock.calls.length, 2);
    const [authCall, registryCall] = mock.calls;
    assert.ok(authCall.url.startsWith(AUTH_PREFIX));
    assert.equal(registryCall.url, 'https://registry-1.docker.io/v2/library/nginx/manifests/latest');
    assert.equal(registryCall.method, 'GET');
    assert.equal(registryCall.headers.get('authorization'), `Bearer ${realToken}`);
    assert.equal(registryCall.headers.get('accept'), manifestAccept);
    assert.equal(registryCall.headers.get('accept-encoding'), 'gzip');
    assert.equal(registryCall.headers.get('user-agent'), 'docker-test-agent/1.0');
    assert.equal(registryCall.headers.get('cookie'), null, 'client cookie must not be forwarded');
    assert.equal(registryCall.headers.get('x-forwarded-for'), null, 'x-forwarded-* must not be forwarded');
    assert.ok(!registryCall.headers.get('authorization').includes('CLIENT_TOKEN_MUST_NOT_LEAK'));

    const second = await request(worker, '/v2/nginx/manifests/latest', {
      headers: { Accept: manifestAccept },
    });
    assert.equal(second.status, 200);
    await second.text();
    assert.equal(authCalls, 1, 'token should be reused from memory cache');
    assert.equal(registryAuthSeen.length, 2);
    assert.deepEqual(registryAuthSeen, [`Bearer ${realToken}`, `Bearer ${realToken}`]);
    assert.equal(mock.calls.length, 3, 'second request should add only one registry fetch');
  } finally { mock.restore(); }
});

test('namespaced and library-prefixed images are not double-prefixed; query strings are preserved', async () => {
  const worker = await loadWorker();
  const scopes = [];
  const registryUrls = [];
  const mock = installMockFetch(async (call) => {
    if (call.url.startsWith(AUTH_PREFIX)) {
      const scope = new URL(call.url).searchParams.get('scope');
      scopes.push(scope);
      return jsonResponse({ token: `REAL_SCOPED_TOKEN_${scopes.length}`, expires_in: 300 });
    }
    if (call.url.startsWith(REGISTRY_PREFIX)) {
      registryUrls.push(new URL(call.url));
      return jsonResponse({ ok: true });
    }
    throw new Error(`unexpected upstream fetch: ${call.url}`);
  });
  try {
    const namespaced = await request(worker, '/v2/bitnami/nginx/manifests/latest');
    assert.equal(namespaced.status, 200);
    await namespaced.text();
    assert.equal(registryUrls[0].pathname, '/v2/bitnami/nginx/manifests/latest');

    const tags = await request(worker, '/v2/nginx/tags/list?n=5&last=abc%2Fdef');
    assert.equal(tags.status, 200);
    await tags.text();
    assert.equal(registryUrls[1].pathname, '/v2/library/nginx/tags/list');
    assert.equal(registryUrls[1].searchParams.get('n'), '5');
    assert.equal(registryUrls[1].searchParams.get('last'), 'abc/def');
    assert.equal(registryUrls[1].search, '?n=5&last=abc%2Fdef');

    const explicitLibrary = await request(worker, '/v2/library/nginx/manifests/latest');
    assert.equal(explicitLibrary.status, 200);
    await explicitLibrary.text();
    assert.equal(registryUrls[2].pathname, '/v2/library/nginx/manifests/latest');
    assert.deepEqual(scopes, ['repository:bitnami/nginx:pull', 'repository:library/nginx:pull']);
    assert.equal(mock.calls.filter((c) => c.url.startsWith(AUTH_PREFIX)).length, 2);
    assert.equal(mock.calls.filter((c) => c.url.startsWith(REGISTRY_PREFIX)).length, 3);
  } finally { mock.restore(); }
});

test('401 with a different scope retries once using the challenge scope', async () => {
  const worker = await loadWorker();
  const challengeScope = 'repository:library/nginx:pull,repository:library/alpine:pull';
  const calls = [];
  let registryCount = 0;
  const mock = installMockFetch(async (call) => {
    if (call.url.startsWith(AUTH_PREFIX)) {
      const scope = new URL(call.url).searchParams.get('scope');
      calls.push(`auth:${scope}`);
      const token = scope.includes('alpine') ? 'REAL_RETRY_TOKEN_2' : 'REAL_RETRY_TOKEN_1';
      return jsonResponse({ token, expires_in: 300 });
    }
    if (call.url.startsWith(REGISTRY_PREFIX)) {
      registryCount += 1;
      calls.push(`registry:${call.headers.get('authorization')}`);
      if (registryCount === 1) {
        return jsonResponse({ errors: [{ code: 'UNAUTHORIZED' }] }, 401, {
          'www-authenticate': `Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="${challengeScope}"`,
        });
      }
      return jsonResponse({ schemaVersion: 2 }, 200, { 'docker-content-digest': 'sha256:retry-ok' });
    }
    throw new Error(`unexpected upstream fetch: ${call.url}`);
  });
  try {
    const res = await request(worker, '/v2/nginx/manifests/latest');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('docker-content-digest'), 'sha256:retry-ok');
    await res.text();
    assert.deepEqual(calls, [
      'auth:repository:library/nginx:pull',
      'registry:Bearer REAL_RETRY_TOKEN_1',
      `auth:${challengeScope}`,
      'registry:Bearer REAL_RETRY_TOKEN_2',
    ]);
  } finally { mock.restore(); }
});

test('persistent 401 after one scope retry rewrites WWW-Authenticate realm to this host', async () => {
  const worker = await loadWorker();
  const challengeScope = 'repository:library/nginx:pull,repository:library/alpine:pull';
  const upstreamChallenge = `Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="${challengeScope}"`;
  const calls = [];
  const mock = installMockFetch(async (call) => {
    if (call.url.startsWith(AUTH_PREFIX)) {
      calls.push(`auth:${new URL(call.url).searchParams.get('scope')}`);
      return jsonResponse({ token: `REAL_PERSISTENT_TOKEN_${calls.length}`, expires_in: 300 });
    }
    if (call.url.startsWith(REGISTRY_PREFIX)) {
      calls.push(`registry:${call.headers.get('authorization')}`);
      return jsonResponse({ errors: [{ code: 'UNAUTHORIZED', message: 'authentication required' }] }, 401, {
        'www-authenticate': upstreamChallenge,
      });
    }
    throw new Error(`unexpected upstream fetch: ${call.url}`);
  });
  try {
    const res = await request(worker, '/v2/nginx/manifests/latest');
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const expectedChallenge = `Bearer realm="https://mirror.example.com/token",service="registry.docker.io",scope="${challengeScope}"`;
    assert.equal(res.headers.get('www-authenticate'), expectedChallenge);
    assert.ok(!res.headers.get('www-authenticate').includes('auth.docker.io'));
    assert.ok(!res.headers.get('www-authenticate').includes('registry-1.docker.io'));
    const body = await res.json();
    assert.equal(body.errors[0].code, 'UNAUTHORIZED');
    assert.equal(calls.filter((c) => c.startsWith('auth:')).length, 2, 'exactly one retry token fetch');
    assert.equal(calls.filter((c) => c.startsWith('registry:')).length, 2, 'exactly one registry retry');
  } finally { mock.restore(); }
});

test('401 with unchanged scope does not retry and still rewrites realm', async () => {
  const worker = await loadWorker();
  const upstreamChallenge = 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/nginx:pull"';
  const calls = [];
  const mock = installMockFetch(async (call) => {
    if (call.url.startsWith(AUTH_PREFIX)) {
      calls.push('auth');
      return jsonResponse({ token: 'REAL_SAME_SCOPE_TOKEN', expires_in: 300 });
    }
    if (call.url.startsWith(REGISTRY_PREFIX)) {
      calls.push('registry');
      return jsonResponse({ errors: [{ code: 'UNAUTHORIZED' }] }, 401, { 'www-authenticate': upstreamChallenge });
    }
    throw new Error(`unexpected upstream fetch: ${call.url}`);
  });
  try {
    const res = await request(worker, '/v2/nginx/manifests/latest');
    assert.equal(res.status, 401);
    assert.equal(
      res.headers.get('www-authenticate'),
      'Bearer realm="https://mirror.example.com/token",service="registry.docker.io",scope="repository:library/nginx:pull"',
    );
    await res.text();
    assert.deepEqual(calls, ['auth', 'registry'], 'same scope must not be retried');
  } finally { mock.restore(); }
});

test('307 blob redirect is rewritten to /_cdn/ and CDN forwards Range and headers', async () => {
  const worker = await loadWorker();
  const cdnUrl = 'https://production.cloudflare.docker.com/registry-v2/blobs/sha256/ab/abc123/data?verify=token123&expires=999';
  const expectedRedirect = 'https://mirror.example.com/_cdn/production.cloudflare.docker.com/registry-v2/blobs/sha256/ab/abc123/data?verify=token123&expires=999';
  let registryCalls = 0;
  const mock = installMockFetch(async (call) => {
    if (call.url.startsWith(AUTH_PREFIX)) {
      return jsonResponse({ token: 'REAL_BLOB_TOKEN', expires_in: 300 });
    }
    if (call.url === 'https://registry-1.docker.io/v2/library/nginx/blobs/sha256:abc123') {
      registryCalls += 1;
      return new Response(null, { status: 307, headers: { location: cdnUrl } });
    }
    if (call.url === cdnUrl) {
      if (call.method === 'HEAD') {
        return new Response(null, { status: 200, headers: { 'content-type': 'application/octet-stream', 'content-length': '100' } });
      }
      return new Response('DATA', {
        status: 206,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': '4',
          'content-range': 'bytes 0-3/100',
          'accept-ranges': 'bytes',
          etag: '"etag-cdn"',
          'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT',
          'cache-control': 'public, max-age=3600',
          'x-amz-meta-secret': 'must-not-be-forwarded',
        },
      });
    }
    throw new Error(`unexpected upstream fetch: ${call.url}`);
  });
  try {
    const blob = await request(worker, '/v2/nginx/blobs/sha256:abc123', {
      headers: { Accept: 'application/octet-stream' },
    });
    assert.equal(blob.status, 307);
    assert.equal(blob.headers.get('location'), expectedRedirect);
    assert.equal(blob.headers.get('access-control-allow-origin'), '*');
    assert.equal(await blob.text(), '');
    assert.equal(registryCalls, 1);

    const cdn = await request(worker, '/_cdn/production.cloudflare.docker.com/registry-v2/blobs/sha256/ab/abc123/data?verify=token123&expires=999', {
      headers: {
        Range: 'bytes=0-3',
        'If-Range': '"etag-cdn"',
        'User-Agent': 'blob-client/1.0',
        Authorization: 'Bearer CLIENT_CDN_TOKEN_MUST_NOT_LEAK',
        Cookie: 'cid=CLIENT_CDN_COOKIE',
      },
    });
    assert.equal(cdn.status, 206);
    assert.equal(await cdn.text(), 'DATA');
    assert.equal(cdn.headers.get('content-type'), 'application/octet-stream');
    assert.equal(cdn.headers.get('content-length'), '4');
    assert.equal(cdn.headers.get('content-range'), 'bytes 0-3/100');
    assert.equal(cdn.headers.get('accept-ranges'), 'bytes');
    assert.equal(cdn.headers.get('etag'), '"etag-cdn"');
    assert.equal(cdn.headers.get('last-modified'), 'Wed, 01 Jan 2025 00:00:00 GMT');
    assert.equal(cdn.headers.get('cache-control'), 'public, max-age=3600');
    assert.equal(cdn.headers.get('x-amz-meta-secret'), null);
    assert.equal(cdn.headers.get('access-control-allow-origin'), '*');

    const cdnCall = mock.calls.at(-1);
    assert.equal(cdnCall.url, cdnUrl);
    assert.equal(cdnCall.method, 'GET');
    assert.equal(cdnCall.headers.get('range'), 'bytes=0-3');
    assert.equal(cdnCall.headers.get('if-range'), '"etag-cdn"');
    assert.equal(cdnCall.headers.get('user-agent'), 'blob-client/1.0');
    assert.equal(cdnCall.headers.get('authorization'), null, 'client Authorization must not reach CDN');
    assert.equal(cdnCall.headers.get('cookie'), null, 'client Cookie must not reach CDN');

    const cdnHead = await request(worker, '/_cdn/production.cloudflare.docker.com/registry-v2/blobs/sha256/ab/abc123/data?verify=token123&expires=999', { method: 'HEAD' });
    assert.equal(cdnHead.status, 200);
    assert.equal(cdnHead.headers.get('content-length'), '100');
    assert.equal(await cdnHead.text(), '');
    assert.equal(mock.calls.at(-1).method, 'HEAD');
  } finally { mock.restore(); }
});

test('CDN whitelist rejects non-whitelisted hosts without fetching', async () => {
  const worker = await loadWorker();
  const mock = installMockFetch(async (call) => {
    throw new Error(`disallowed CDN host reached fetch: ${call.url}`);
  });
  try {
    const rejected = [
      '/_cdn/evil.example.com/payload',
      '/_cdn/notdocker.com/v2/',
      '/_cdn/cloudflarestorage.com/bucket/key',
      '/_cdn/amazonaws.com/bucket/key',
      '/_cdn/docker.io.evil.example/v2/',
      '/_cdn/evil.example@docker.io/v2/',
      '/_cdn//docker.io/v2/',
    ];
    for (const pathname of rejected) {
      const res = await request(worker, pathname);
      assert.equal(res.status, 502, pathname);
      assert.equal(res.headers.get('access-control-allow-origin'), '*', pathname);
      const body = await res.json();
      assert.ok(Array.isArray(body.errors), pathname);
      assert.equal(body.errors[0].code, 'UPSTREAM_REDIRECT_BLOCKED', pathname);
    }
    assert.equal(mock.calls.length, 0, 'rejected CDN hosts must never trigger fetch');
  } finally { mock.restore(); }
});

test('upstream redirects to unsafe hosts or non-HTTPS locations return 502', async () => {
  const unsafeLocations = [
    'https://evil.example.com/blob',
    'http://production.cloudflare.docker.com/blob',
    'https://cloudflarestorage.com/bucket/blob',
    'https://docker.io.evil.example/blob',
  ];
  for (const location of unsafeLocations) {
    const worker = await loadWorker();
    let redirectCalls = 0;
    const mock = installMockFetch(async (call) => {
      if (call.url.startsWith(AUTH_PREFIX)) return jsonResponse({ token: 'REAL_REDIRECT_TOKEN', expires_in: 300 });
      if (call.url.startsWith(REGISTRY_PREFIX)) {
        redirectCalls += 1;
        return new Response(null, { status: 302, headers: { location } });
      }
      throw new Error(`unexpected upstream fetch: ${call.url}`);
    });
    try {
      const res = await request(worker, '/v2/nginx/blobs/sha256:unsafe');
      assert.equal(res.status, 502, location);
      assert.equal(res.headers.get('location'), null, location);
      const body = await res.json();
      assert.equal(body.errors[0].code, 'UPSTREAM_REDIRECT_BLOCKED', location);
      assert.equal(redirectCalls, 1);
    } finally { mock.restore(); }
  }
});

test('DH credentials use Basic auth at auth.docker.io but never leak into responses', async () => {
  const worker = await loadWorker();
  const env = { DH_USERNAME: 'dh-user', DH_PASSWORD: 'super-secret-pass' };
  const expectedBasic = `Basic ${Buffer.from('dh-user:super-secret-pass', 'utf8').toString('base64')}`;
  const realToken = 'REAL_UPSTREAM_TOKEN_DO_NOT_LEAK_9f8e7d';
  const authHeaders = [];
  const registryAuth = [];
  const mock = installMockFetch(async (call) => {
    if (call.url.startsWith(AUTH_PREFIX)) {
      authHeaders.push(call.headers.get('authorization'));
      return jsonResponse({ token: realToken, access_token: realToken, expires_in: 300 });
    }
    if (call.url.startsWith(REGISTRY_PREFIX)) {
      registryAuth.push(call.headers.get('authorization'));
      return jsonResponse({ schemaVersion: 2, layers: [] }, 200, { 'docker-content-digest': 'sha256:creds-ok' });
    }
    throw new Error(`unexpected upstream fetch: ${call.url}`);
  });
  try {
    const res = await request(worker, '/v2/nginx/manifests/latest', {}, env);
    assert.equal(res.status, 200);
    assert.equal(authHeaders.length, 1);
    assert.equal(authHeaders[0], expectedBasic);
    assert.equal(registryAuth.length, 1);
    assert.equal(registryAuth[0], `Bearer ${realToken}`);
    const manifestText = await res.text();
    const manifestHeaders = headerDump(res.headers);
    for (const secret of ['dh-user', 'super-secret-pass', expectedBasic, realToken, 'REAL_UPSTREAM_TOKEN']) {
      assert.ok(!manifestText.includes(secret), `manifest body leaked ${secret}`);
      assert.ok(!manifestHeaders.includes(secret), `manifest headers leaked ${secret}`);
    }

    const tokenRes = await request(worker, '/token', {}, env);
    assert.equal(tokenRes.status, 200);
    const tokenText = await tokenRes.text();
    const tokenHeaders = headerDump(tokenRes.headers);
    for (const secret of ['dh-user', 'super-secret-pass', expectedBasic, realToken, 'REAL_UPSTREAM_TOKEN']) {
      assert.ok(!tokenText.includes(secret), `/token body leaked ${secret}`);
      assert.ok(!tokenHeaders.includes(secret), `/token headers leaked ${secret}`);
    }
    assert.equal(JSON.parse(tokenText).token, 'proxy');
    assert.equal(authHeaders.length, 1, '/token must not fetch auth.docker.io');
  } finally { mock.restore(); }
});

test('DH Basic auth is only used when both username and password are configured', async () => {
  const worker = await loadWorker();
  let authHeader = 'not-called';
  const mock = installMockFetch(async (call) => {
    if (call.url.startsWith(AUTH_PREFIX)) {
      authHeader = call.headers.get('authorization');
      return jsonResponse({ token: 'REAL_ANON_TOKEN', expires_in: 300 });
    }
    if (call.url.startsWith(REGISTRY_PREFIX)) return jsonResponse({ schemaVersion: 2 });
    throw new Error(`unexpected upstream fetch: ${call.url}`);
  });
  try {
    const res = await request(worker, '/v2/nginx/manifests/latest', {}, { DH_USERNAME: 'only-user' });
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(authHeader, null);
  } finally { mock.restore(); }
});

test('upstream fetch exceptions return structured 502 JSON without leaking details', async () => {
  const worker = await loadWorker();
  const mock = installMockFetch(async (call) => {
    throw new Error(`ECONNREFUSED internal-secret-host.local for ${call.url}`);
  });
  try {
    const res = await request(worker, '/v2/nginx/manifests/latest', {}, { DH_PASSWORD: 'pw-secret' });
    assert.equal(res.status, 502);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const text = await res.text();
    assert.deepEqual(JSON.parse(text), { errors: [{ code: 'UPSTREAM_UNAVAILABLE', message: 'upstream unreachable' }] });
    for (const forbidden of ['ECONNREFUSED', 'internal-secret-host', 'pw-secret', 'Error']) {
      assert.ok(!text.includes(forbidden), `502 body leaked ${forbidden}`);
    }
    assert.equal(mock.calls.length, 1, 'auth fetch failure must short-circuit with 502');

    const cdnRes = await request(worker, '/_cdn/registry-1.docker.io/v2/');
    assert.equal(cdnRes.status, 502);
    const cdnText = await cdnRes.text();
    assert.deepEqual(JSON.parse(cdnText), { errors: [{ code: 'UPSTREAM_UNAVAILABLE', message: 'upstream unreachable' }] });
    assert.ok(!cdnText.includes('internal-secret-host'));
    assert.equal(mock.calls.at(-1).url, 'https://registry-1.docker.io/v2/');
  } finally { mock.restore(); }
});

test('HEAD manifest and CDN requests pass through headers with no body', async () => {
  const worker = await loadWorker();
  const mock = installMockFetch(async (call) => {
    if (call.url.startsWith(AUTH_PREFIX)) return jsonResponse({ token: 'REAL_HEAD_TOKEN', expires_in: 300 });
    if (call.url === 'https://registry-1.docker.io/v2/library/nginx/manifests/latest') {
      assert.equal(call.method, 'HEAD');
      return new Response(null, {
        status: 200,
        headers: {
          'content-type': 'application/vnd.docker.distribution.manifest.v2+json',
          'content-length': '777',
          'docker-content-digest': 'sha256:head',
          etag: '"head-etag"',
          'docker-ratelimit-source': '203.0.113.99',
        },
      });
    }
    if (call.url === 'https://docker.io/registry/foo') {
      assert.equal(call.method, 'HEAD');
      return new Response(null, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': '888',
          'accept-ranges': 'bytes',
          etag: '"cdn-head"',
        },
      });
    }
    throw new Error(`unexpected upstream fetch: ${call.url}`);
  });
  try {
    const manifest = await request(worker, '/v2/nginx/manifests/latest', { method: 'HEAD', headers: { Accept: 'application/vnd.docker.distribution.manifest.v2+json' } });
    assert.equal(manifest.status, 200);
    assert.equal(manifest.headers.get('content-length'), '777');
    assert.equal(manifest.headers.get('docker-content-digest'), 'sha256:head');
    assert.equal(manifest.headers.get('etag'), '"head-etag"');
    assert.equal(manifest.headers.get('docker-ratelimit-source'), null);
    assert.equal(await manifest.text(), '');

    const cdn = await request(worker, '/_cdn/docker.io/registry/foo', { method: 'HEAD' });
    assert.equal(cdn.status, 200);
    assert.equal(cdn.headers.get('content-length'), '888');
    assert.equal(cdn.headers.get('accept-ranges'), 'bytes');
    assert.equal(cdn.headers.get('etag'), '"cdn-head"');
    assert.equal(await cdn.text(), '');

    const health = await request(worker, '/healthz', { method: 'HEAD' });
    assert.equal(health.status, 200);
    assert.equal(await health.text(), '');
  } finally { mock.restore(); }
});

let passed = 0;
let failed = 0;
for (const { name, fn } of tests) {
  try {
    await fn();
    passed += 1;
    console.log(`ok ${passed + failed} - ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`not ok ${passed + failed} - ${name}`);
    console.error(error && error.stack ? error.stack : String(error));
  }
}
console.log(`${failed === 0 ? 'PASS' : 'FAIL'} ${passed}/${tests.length} tests`);
if (failed > 0) process.exitCode = 1;
