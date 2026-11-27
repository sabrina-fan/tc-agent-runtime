import type { NextRequest } from 'next/server';
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
async function proxy(req: NextRequest, ctx: { params: Promise<{ segments: string[] }> }) {
  const host = req.headers.get('host') ?? '';
  const origin = req.headers.get('origin');
  const site = req.headers.get('sec-fetch-site');
  if (
    !/^(127\.0\.0\.1|localhost):12089$/.test(host) ||
    (origin && origin !== `http://${host}`) ||
    (site && !['same-origin', 'none'].includes(site))
  )
    return Response.json({ code: 'CROSS_ORIGIN_NOT_ALLOWED' }, { status: 403 });
  const { segments } = await ctx.params;
  if (segments.some(s => !s || !/^[a-zA-Z0-9_-]+$/.test(s)))
    return Response.json({ code: 'INVALID_PATH' }, { status: 400 });
  const headers: Record<string, string> = {};
  let body: string | undefined;
  if (req.method !== 'GET') {
    if (!req.headers.get('content-type')?.startsWith('application/json'))
      return Response.json({ code: 'JSON_REQUIRED' }, { status: 415 });
    body = await req.text();
    if (Buffer.byteLength(body) > 16000) return Response.json({ code: 'BODY_TOO_LARGE' }, { status: 413 });
    headers['content-type'] = 'application/json';
    headers['x-lifecycle-console'] = req.headers.get('x-lifecycle-console') ?? '';
  }
  try {
    const response = await fetch('http://127.0.0.1:12088/api/' + segments.join('/'), {
      method: req.method,
      headers,
      body,
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    const outputHeaders = new Headers({ 'cache-control': 'no-store' });
    for (const key of ['content-type', 'content-disposition', 'x-content-type-options']) {
      const value = response.headers.get(key);
      if (value) outputHeaders.set(key, value);
    }
    return new Response(response.body, { status: response.status, headers: outputHeaders });
  } catch {
    return Response.json({ code: 'VIEWER_UNAVAILABLE' }, { status: 503 });
  }
}
export { proxy as GET, proxy as POST, proxy as PUT };
