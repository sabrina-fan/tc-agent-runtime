import { createHash, timingSafeEqual } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { z } from 'zod';

export const platformAgentIds = ['teacher-twin', 'teacher-assistant', 'ai-2-1'] as const;
export type PlatformAgentId = (typeof platformAgentIds)[number];
export const searchScope = 'rag:2-1:search';
export const answerScope = (agentId: PlatformAgentId) => `agent:${agentId}:answer` as const;
const scopes = z.enum([searchScope, ...platformAgentIds.map(answerScope)]);
const tokenPattern = /^[A-Za-z0-9_-]{43,128}$/u;
export const platformServiceIdentity = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/u);
const credentialsSchema = z
  .array(
    z.strictObject({
      service: platformServiceIdentity,
      tokens: z.array(z.string().regex(tokenPattern)).min(1).max(2),
      scopes: z.array(scopes).min(1),
    }),
  )
  .min(1)
  .max(32);
const digest = (value: string) => createHash('sha256').update(value).digest();

export function loadPlatformCredentials(path: string) {
  try {
    const fd = openSync(path, 'r');
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || (file.mode & 0o077) !== 0 || file.size > 32768) throw new Error();
      return createPlatformAuthenticator(JSON.parse(readFileSync(fd, 'utf8')));
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error('PLATFORM_CREDENTIALS_INVALID');
  }
}

export function createPlatformAuthenticator(raw: unknown) {
  const seen = new Set<string>();
  const credentials = credentialsSchema.parse(raw).flatMap(entry =>
    entry.tokens.map(token => {
      const hash = digest(token);
      const encoded = hash.toString('hex');
      if (seen.has(encoded)) throw new Error('PLATFORM_DUPLICATE_TOKEN');
      seen.add(encoded);
      return { service: entry.service, hash, scopes: new Set(entry.scopes) };
    }),
  );
  return (authorization: string | undefined, required: z.infer<typeof scopes>) => {
    const token = /^Bearer ([A-Za-z0-9_-]{43,128})$/iu.exec(authorization ?? '')?.[1];
    if (!token) return { status: 401 } as const;
    const hash = digest(token);
    let identity: (typeof credentials)[number] | undefined;
    for (const credential of credentials) {
      if (timingSafeEqual(hash, credential.hash)) identity = credential;
    }
    if (!identity) return { status: 401 } as const;
    if (!identity.scopes.has(required)) return { status: 403 } as const;
    return { status: 200, service: identity.service } as const;
  };
}

export type PlatformAuthenticator = ReturnType<typeof createPlatformAuthenticator>;
