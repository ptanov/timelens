// Serves archive objects from the private R2 bucket (binding BUCKET) under
// /media/<key>. Runs after _middleware.js, so only visitors with a valid key
// get here. Only the known key layout is served; everything else is 404.

const ALLOWED = new RegExp('^(?:' + [
  'index\\.json',
  'status/[a-z0-9-]+\\.json',
  'manifests/[a-z0-9-]+/\\d{4}-\\d{2}-\\d{2}\\.json',
  'daily/[a-z0-9-]+\\.json',
  'frames/[a-z0-9-]+/\\d{4}/\\d{2}/\\d{2}/\\d{6}\\.jpg',
  'thumbs/[a-z0-9-]+/\\d{4}/\\d{2}/\\d{2}/\\d{6}\\.jpg',
  'videos/[a-z0-9-]+/\\d{4}/\\d{2}/\\d{2}\\.(?:mp4|json)',
].join('|') + ')$');

const notFound = () => new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });

export async function onRequestGet({ params, request, env }) {
  const key = [].concat(params.path || []).join('/');
  if (!ALLOWED.test(key)) return notFound();

  const object = await env.BUCKET.get(key, {
    onlyIf: request.headers,   // If-None-Match / If-Modified-Since -> 304
    range: request.headers,    // Range requests (video seeking)
  });
  if (object === null) return notFound();

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('ETag', object.httpEtag);
  headers.set('Accept-Ranges', 'bytes');
  // Content is private: let the browser cache it, but never shared caches.
  const cache = headers.get('Cache-Control') || 'no-cache';
  headers.set('Cache-Control', /\bpublic\b/.test(cache) ? cache.replace(/\bpublic\b/, 'private') : `private, ${cache}`);

  if (!('body' in object)) {
    return new Response(null, { status: 304, headers });   // precondition matched
  }

  if (request.headers.has('Range') && object.range) {
    let { offset, length, suffix } = object.range;
    if (suffix !== undefined) { offset = object.size - suffix; length = suffix; }
    offset = offset || 0;
    if (length === undefined) length = object.size - offset;
    headers.set('Content-Range', `bytes ${offset}-${offset + length - 1}/${object.size}`);
    headers.set('Content-Length', String(length));
    return new Response(object.body, { status: 206, headers });
  }

  headers.set('Content-Length', String(object.size));
  return new Response(object.body, { status: 200, headers });
}
