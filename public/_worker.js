// Cloudflare Pages Advanced Mode worker: pull-only Docker Hub mirror.
// Web standards only. No Node APIs, credentials logging, or client auth passthrough.

const ALLOWED_METHODS = 'GET, HEAD, OPTIONS';
const UPSTREAM = 'https://registry-1.docker.io';
const AUTH_URL = 'https://auth.docker.io/token';
const PLACEHOLDER_TOKEN = 'proxy';
const TOKEN_CACHE_MAX = 1000;
const TOKEN_NEGATIVE_MS = 30_000;
const TOKEN_MARGIN_S = 60;
const tokenCache = new Map();

const FORWARD_REQUEST_HEADERS = [
  'accept', 'accept-encoding', 'user-agent', 'range', 'if-range', 'if-none-match', 'if-modified-since',
];
const CDN_REQUEST_HEADERS = ['range', 'if-range', 'if-none-match', 'if-modified-since', 'user-agent'];
const V2_RESPONSE_HEADERS = [
  'content-type', 'content-length', 'content-encoding', 'docker-content-digest', 'etag',
  'last-modified', 'content-range', 'accept-ranges', 'retry-after', 'link', 'cache-control',
  'content-disposition', 'content-language', 'www-authenticate',
];
const CDN_RESPONSE_HEADERS = [
  'content-type', 'content-length', 'content-encoding', 'content-range', 'accept-ranges',
  'etag', 'last-modified', 'cache-control', 'content-disposition', 'content-language',
];
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const REPO_ACTIONS = new Set(['manifests', 'blobs', 'tags', 'referrers']);
const CORS_EXPOSE = [
  'Docker-Distribution-Api-Version', 'Docker-Content-Digest', 'Content-Type', 'Content-Length',
  'Content-Range', 'Accept-Ranges', 'ETag', 'Last-Modified', 'Retry-After', 'Link', 'WWW-Authenticate',
].join(', ');

function addCors(headers) {
  headers.set('access-control-allow-origin', '*');
  headers.set('access-control-expose-headers', CORS_EXPOSE);
  return headers;
}

function withCors(extra = {}) {
  return addCors(new Headers(extra));
}

function jsonResponse(data, status, request, extraHeaders = {}) {
  const headers = withCors({ 'content-type': 'application/json; charset=utf-8', ...extraHeaders });
  const body = request.method === 'HEAD' ? null : JSON.stringify(data);
  return new Response(body, { status, headers });
}

function errorResponse(status, code, message, request, extraHeaders = {}) {
  return jsonResponse({ errors: [{ code, message }] }, status, request, extraHeaders);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function pickHeaders(source, names) {
  const out = new Headers();
  for (const name of names) {
    const value = source.get(name);
    if (value !== null) out.set(name, value);
  }
  return out;
}

function isNullBodyStatus(status) {
  return status === 204 || status === 304 || (status >= 100 && status < 200);
}

function basicAuth(user, pass) {
  const bytes = new TextEncoder().encode(`${user}:${pass}`);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `Basic ${btoa(binary)}`;
}

function cachedToken(key, now) {
  const entry = tokenCache.get(key);
  if (!entry) return undefined;
  if (now < entry.until) return entry.token;
  tokenCache.delete(key);
  return undefined;
}

function storeToken(key, token, ttlMs, now) {
  if (ttlMs <= 0) return;
  if (!tokenCache.has(key) && tokenCache.size >= TOKEN_CACHE_MAX) {
    const oldest = tokenCache.keys().next().value;
    if (oldest !== undefined) tokenCache.delete(oldest);
  }
  tokenCache.set(key, { token, until: now + ttlMs });
}

async function acquireToken(scope, env) {
  const username = env && env.DH_USERNAME ? String(env.DH_USERNAME) : '';
  const password = env && env.DH_PASSWORD ? String(env.DH_PASSWORD) : '';
  const useBasic = Boolean(username && password);
  const key = `${useBasic ? username : 'anonymous'}|${scope}`;
  const now = Date.now();
  const cached = cachedToken(key, now);
  if (cached !== undefined) return cached;
  let token = null;
  try {
    const authUrl = new URL(AUTH_URL);
    authUrl.searchParams.set('service', 'registry.docker.io');
    authUrl.searchParams.set('scope', scope);
    const headers = { accept: 'application/json' };
    if (useBasic) headers.authorization = basicAuth(username, password);
    const response = await fetch(authUrl.toString(), { method: 'GET', headers });
    if (response.ok) {
      const data = await response.json();
      const value = data && (data.token || data.access_token);
      if (typeof value === 'string' && value) {
        token = value;
        const expires = Number(data.expires_in);
        const ttlSeconds = Number.isFinite(expires) && expires > 0 ? expires - TOKEN_MARGIN_S : 240;
        if (ttlSeconds > 0) storeToken(key, token, ttlSeconds * 1000, now);
        return token;
      }
    }
  } catch (error) {
    storeToken(key, null, TOKEN_NEGATIVE_MS, now);
    throw error;
  }
  storeToken(key, null, TOKEN_NEGATIVE_MS, now);
  return null;
}

function rewriteRepositoryPath(pathname) {
  const parts = pathname.slice('/v2/'.length).split('/');
  let actionIndex = -1;
  for (let i = 0; i < parts.length; i += 1) {
    if (REPO_ACTIONS.has(parts[i])) { actionIndex = i; break; }
  }
  const repoParts = actionIndex >= 0 ? parts.slice(0, actionIndex) : parts;
  const upstreamParts = actionIndex === 1 && parts[0] ? ['library', ...parts] : parts;
  const repo = (actionIndex === 1 && parts[0] ? ['library', parts[0]] : repoParts).filter(Boolean).join('/');
  return {
    upstreamPath: `/v2/${upstreamParts.join('/')}`,
    scope: repo ? `repository:${repo}:pull` : '',
  };
}

function scopeFromChallenge(value) {
  const match = /(?:^|,|\s)scope=(?:"([^"]*)"|([^,\s]+))/i.exec(value || '');
  return match ? String(match[1] ?? match[2] ?? '').trim() : '';
}

function rewriteRealm(value, host) {
  const realm = `realm="https://${host}/token"`;
  if (!value) return `Bearer ${realm}`;
  if (/realm="[^"]*"/i.test(value)) return value.replace(/realm="[^"]*"/i, realm);
  if (/realm=[^,\s]+/i.test(value)) return value.replace(/realm=[^,\s]+/i, realm);
  return `${value}, ${realm}`;
}

function isAllowedCdnHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return host === 'docker.com' || host.endsWith('.docker.com') ||
    host === 'docker.io' || host.endsWith('.docker.io') ||
    host.endsWith('.cloudflarestorage.com') || host.endsWith('.amazonaws.com');
}

function htmlPage(host) {
  const h = escapeHtml(host);
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>Docker Hub 镜像代理</title>',
    '<style>body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;line-height:1.65;margin:0;background:#f6f8fa;color:#1f2328}main{max-width:820px;margin:40px auto;padding:28px 32px;background:#fff;border:1px solid #d0d7de;border-radius:10px}h1{margin-top:0;font-size:1.7rem}h2{font-size:1.15rem;margin-top:1.8rem}code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;background:#eff1f3;border-radius:4px;padding:.15em .35em}pre{background:#0d1117;color:#e6edf3;padding:14px 16px;border-radius:8px;overflow:auto}pre code{background:transparent;color:inherit;padding:0}li{margin:.3rem 0}</style>',
    '</head><body><main>',
    '<h1>Docker Hub 镜像代理</h1>',
    `<p>当前访问域名：<code>${h}</code>。本服务只读、仅拉取，不提供推送或删除。</p>`,
    '<h2>直接拉取镜像</h2>',
    `<pre><code>docker pull ${h}/nginx`, `docker pull ${h}/bitnami/nginx</code></pre>`,
    '<h2>配置 Docker 镜像加速</h2>',
    '<p>编辑 <code>/etc/docker/daemon.json</code>：</p>',
    `<pre><code>{`, `  "registry-mirrors": ["https://${h}"]`, `}</code></pre>`,
    '<p>保存后重启 Docker：<code>sudo systemctl restart docker</code>，然后执行 <code>docker pull nginx</code>。</p>',
    '<h2>可用接口</h2><ul>',
    '<li><code>GET /v2/</code>：Docker Registry v2 入口</li>',
    '<li><code>GET /token</code>：代理占位令牌，不是 Docker Hub 账号令牌</li>',
    '<li><code>GET /healthz</code>：健康检查</li>',
    '</ul>',
    '</main></body></html>',
  ].join('\n');
}

async function handleV2(request, url, env) {
  const { upstreamPath, scope: initialScope } = rewriteRepositoryPath(url.pathname);
  let target;
  try {
    target = new URL(upstreamPath, UPSTREAM);
    target.search = url.search;
  } catch (_) {
    return errorResponse(502, 'UPSTREAM_UNAVAILABLE', 'upstream unreachable', request);
  }
  const baseHeaders = new Headers();
  for (const name of FORWARD_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) baseHeaders.set(name, value);
  }
  const doFetch = (token) => {
    const headers = new Headers(baseHeaders);
    if (token) headers.set('authorization', `Bearer ${token}`);
    return fetch(target.toString(), { method: request.method, headers, redirect: 'manual' });
  };
  let scope = initialScope;
  let response;
  try {
    let token = scope ? await acquireToken(scope, env) : null;
    response = await doFetch(token);
    if (response.status === 401) {
      const nextScope = scopeFromChallenge(response.headers.get('www-authenticate'));
      if (nextScope && nextScope !== scope) {
        try { if (response.body) await response.body.cancel(); } catch (_) {}
        scope = nextScope;
        token = await acquireToken(scope, env);
        response = await doFetch(token);
      }
    }
  } catch (_) {
    return errorResponse(502, 'UPSTREAM_UNAVAILABLE', 'upstream unreachable', request);
  }
  const nullBody = request.method === 'HEAD' || isNullBodyStatus(response.status);
  if (response.status === 401) {
    const headers = pickHeaders(response.headers, V2_RESPONSE_HEADERS);
    const challenge = response.headers.get('www-authenticate');
    if (challenge) headers.set('www-authenticate', rewriteRealm(challenge, url.host));
    return new Response(nullBody ? null : response.body, { status: 401, headers: addCors(headers) });
  }
  if (REDIRECT_STATUSES.has(response.status)) {
    const location = response.headers.get('location');
    if (location) {
      let redirect;
      try { redirect = new URL(location, UPSTREAM); } catch (_) { redirect = null; }
      if (!redirect || redirect.protocol !== 'https:' || !isAllowedCdnHost(redirect.hostname)) {
        return errorResponse(502, 'UPSTREAM_REDIRECT_BLOCKED', 'upstream redirect blocked', request);
      }
      const headers = pickHeaders(response.headers, V2_RESPONSE_HEADERS);
      headers.set('location', `https://${url.host}/_cdn/${redirect.host}${redirect.pathname}${redirect.search}`);
      return new Response(null, { status: response.status, headers: addCors(headers) });
    }
  }
  const headers = pickHeaders(response.headers, V2_RESPONSE_HEADERS);
  headers.delete('docker-ratelimit-source');
  return new Response(nullBody ? null : response.body, { status: response.status, headers: addCors(headers) });
}

async function handleCdn(request, url) {
  const raw = url.pathname.slice('/_cdn/'.length) + url.search;
  if (!raw || raw.startsWith('/')) {
    return errorResponse(502, 'UPSTREAM_REDIRECT_BLOCKED', 'cdn host not allowed', request);
  }
  let target;
  try { target = new URL(`https://${raw}`); } catch (_) { target = null; }
  if (!target || target.protocol !== 'https:' || target.username || target.password || !isAllowedCdnHost(target.hostname)) {
    return errorResponse(502, 'UPSTREAM_REDIRECT_BLOCKED', 'cdn host not allowed', request);
  }
  const headers = new Headers();
  for (const name of CDN_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  let response;
  try {
    response = await fetch(target.toString(), { method: request.method, headers, redirect: 'manual' });
  } catch (_) {
    return errorResponse(502, 'UPSTREAM_UNAVAILABLE', 'upstream unreachable', request);
  }
  const nullBody = request.method === 'HEAD' || isNullBodyStatus(response.status);
  const outHeaders = pickHeaders(response.headers, CDN_RESPONSE_HEADERS);
  return new Response(nullBody ? null : response.body, { status: response.status, headers: addCors(outHeaders) });
}

export default {
  async fetch(request, env = {}, ctx = {}) {
    const method = request.method.toUpperCase();
    if (method === 'OPTIONS') {
      const headers = withCors({
        allow: ALLOWED_METHODS,
        'access-control-allow-methods': ALLOWED_METHODS,
        'access-control-allow-headers': 'Authorization, Accept, Accept-Encoding, User-Agent, Range, If-Range, If-None-Match, If-Modified-Since, Content-Type',
        'access-control-max-age': '86400',
      });
      return new Response(null, { status: 204, headers });
    }
    if (method !== 'GET' && method !== 'HEAD') {
      return errorResponse(405, 'METHOD_NOT_ALLOWED', 'only GET, HEAD and OPTIONS are allowed', request, { allow: ALLOWED_METHODS });
    }
    let url;
    try { url = new URL(request.url); } catch (_) {
      return errorResponse(400, 'BAD_REQUEST', 'invalid request URL', request);
    }
    try {
      const pathname = url.pathname;
      if (pathname === '/') {
        const headers = withCors({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
        return new Response(method === 'HEAD' ? null : htmlPage(url.host), { status: 200, headers });
      }
      if (pathname === '/healthz') {
        return jsonResponse({ ok: true, service: 'docker-pages-mirror' }, 200, request, { 'cache-control': 'no-store' });
      }
      if (pathname === '/v2' || pathname === '/v2/') {
        const headers = withCors({ 'content-type': 'application/json; charset=utf-8', 'docker-distribution-api-version': 'registry/2.0' });
        return new Response(method === 'HEAD' ? null : '{}', { status: 200, headers });
      }
      if (pathname === '/token' || pathname === '/v2/token') {
        return jsonResponse({
          token: PLACEHOLDER_TOKEN,
          access_token: PLACEHOLDER_TOKEN,
          expires_in: 300,
          issued_at: new Date().toISOString(),
        }, 200, request, { 'cache-control': 'no-store' });
      }
      if (pathname.startsWith('/v2/')) return await handleV2(request, url, env);
      if (pathname.startsWith('/_cdn/')) return await handleCdn(request, url);
      return errorResponse(404, 'NOT_FOUND', 'route not found', request);
    } catch (_) {
      return errorResponse(502, 'UPSTREAM_UNAVAILABLE', 'upstream unreachable', request);
    }
  },
};
