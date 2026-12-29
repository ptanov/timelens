// Access control for the whole site (viewer and /media/*).
//
// Keys live in the ACCESS_KEYS secret of the Pages project (comma or
// whitespace separated, at least 16 characters each), never in the repository.
//   https://timelens.example/?key=<key>  -> sets a cookie, redirects without the key
//   later requests                       -> allowed while the cookie holds a valid key
// Anything else gets 404, so the site does not even reveal that it exists.
// Removing a key from ACCESS_KEYS (and redeploying) revokes it immediately.

const COOKIE = 'timelens_key';
const COOKIE_MAX_AGE = 400 * 24 * 3600; // browsers cap cookie lifetime at ~400 days
const MIN_KEY_LENGTH = 16;

function configuredKeys(env) {
  return String(env.ACCESS_KEYS || '')
    .split(/[\s,]+/)
    .filter((k) => k.length >= MIN_KEY_LENGTH);
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function isValidKey(key, env) {
  return typeof key === 'string' && key.length > 0 && configuredKeys(env).some((k) => safeEqual(k, key));
}

function readCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i) === name) {
      try { return decodeURIComponent(part.slice(i + 1)); } catch { return null; }
    }
  }
  return null;
}

function notFound() {
  return new Response('Not found', {
    status: 404,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
    },
  });
}

export async function onRequest(context) {
  const { request, env, next } = context;
  const url = new URL(request.url);

  const keyParam = url.searchParams.get('key');
  if (keyParam !== null) {
    if (!isValidKey(keyParam, env)) return notFound();
    url.searchParams.delete('key');
    const location = url.pathname + (url.searchParams.toString() ? '?' + url.searchParams : '');
    return new Response(null, {
      status: 302,
      headers: {
        Location: location,
        'Set-Cookie': `${COOKIE}=${encodeURIComponent(keyParam)}; Max-Age=${COOKIE_MAX_AGE}; Path=/; HttpOnly; Secure; SameSite=Lax`,
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      },
    });
  }

  if (!isValidKey(readCookie(request, COOKIE), env)) return notFound();

  const response = await next();
  const out = new Response(response.body, response);
  out.headers.set('X-Robots-Tag', 'noindex, nofollow');
  out.headers.set('Referrer-Policy', 'no-referrer');
  return out;
}
