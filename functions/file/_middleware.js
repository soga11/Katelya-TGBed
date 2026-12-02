import { errorHandling, telemetryData } from '../utils/middleware';

// 图片/文件内容寻址、永不变化，命中边缘缓存后不再回源 KV。
// CF 免费版 KV 只有 10 万读/天，现有实现每看一张图都要 getWithMetadata 一次，
// 这一层让同一个 URL 在 24 小时内只真正访问一次源站。
const CACHE_TTL_SECONDS = 86400;
const CACHE_PREFIX = '/__cache';
const PASSWORD_PARAMS = ['password', 'pwd', 'pass', 'share_password'];

function buildCacheKey(request) {
  const url = new URL(request.url);
  // 只按 origin + pathname 做键，忽略 ?v= 之类的查询串，避免同一张图被拆成多份缓存
  return new Request(`${url.origin}${CACHE_PREFIX}${url.pathname}`, { method: 'GET' });
}

function shouldBypass(request) {
  if (request.method !== 'GET') return true;
  if (request.headers.has('Range')) return true;
  // 带 Cookie 的请求可能是分享口令授权后的访问，绝不能进共享缓存
  if (request.headers.has('Cookie')) return true;
  const url = new URL(request.url);
  if (PASSWORD_PARAMS.some((name) => url.searchParams.has(name))) return true;
  if (typeof caches === 'undefined' || !caches.default) return true;
  return false;
}

async function fileCache(context) {
  const { request } = context;
  if (shouldBypass(request)) return context.next();

  const cacheKey = buildCacheKey(request);
  const cached = await caches.default.match(cacheKey).catch(() => null);
  if (cached) return cached;

  let response;
  try {
    response = await context.next();
  } catch (error) {
    const message = String(error?.message || '');
    // KV 每日读取额度用尽时不要抛 502 白页，返回可重试的 503
    if (/limit exceeded|KV (get|put|list)/i.test(message)) {
      return new Response('存储读取额度暂时用尽，请稍后重试', {
        status: 503,
        headers: { 'Retry-After': '3600', 'Cache-Control': 'no-store' },
      });
    }
    throw error;
  }

  if (response.status !== 200) return response;
  if (response.headers.has('Set-Cookie')) return response;
  if (response.headers.has('Content-Range')) return response;

  // 只放大路由层已经明确允许缓存的响应，不自行改判。
  // [id].js 会把带口令/下载次数/有效期的分享链接标成 no-store，
  // 这里必须尊重它，否则边缘缓存会让次数限制和过期时间形同虚设。
  const upstreamCacheControl = (response.headers.get('Cache-Control') || '').toLowerCase();
  if (upstreamCacheControl.includes('no-store') || !upstreamCacheControl.includes('public')) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.set('Cache-Control', `public, max-age=${CACHE_TTL_SECONDS}`);
  headers.set('CDN-Cache-Control', `public, max-age=${CACHE_TTL_SECONDS}`);
  headers.delete('Set-Cookie');

  const outgoing = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });

  if (typeof context.waitUntil === 'function') {
    context.waitUntil(caches.default.put(cacheKey, outgoing.clone()).catch(() => {}));
  }

  return outgoing;
}

export const onRequest = [fileCache, errorHandling, telemetryData];
