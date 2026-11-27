import { z } from 'zod';

// 仅接受序列化后的精确源，不修剪或规范化调用方输入。
export const sidebarOriginSchema = z.string().max(2048).refine(value => {
  try {
    const url = new URL(value);
    const localTest = process.env.NODE_ENV === 'test' && url.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return (url.protocol === 'https:' || localTest) && value === url.origin &&
      !url.username && !url.password && !url.search && !url.hash && url.pathname === '/';
  } catch { return false; }
}, '必须是精确 HTTPS Origin；仅测试环境允许 HTTP 回环源');

export function parseSidebarAllowedOrigins(value: string | undefined): readonly string[] {
  return value === undefined ? [] : z.array(sidebarOriginSchema).min(1).max(32).parse(value.split(','));
}

export function sidebarOriginPolicy(origins: readonly string[] = []) {
  const allowed = new Set(z.array(sidebarOriginSchema).max(32).parse(origins));
  return {
    enabled: allowed.size > 0,
    allows(origin: string | undefined): origin is string { return origin !== undefined && allowed.has(origin); },
    allowsPreflight(method: string | string[] | undefined, headers: string | string[] | undefined) {
      if (method !== 'POST' || Array.isArray(headers)) return false;
      return headers === undefined || headers.split(',').every(header => ['content-type', 'accept'].includes(header.trim().toLowerCase()));
    },
  };
}
