import { readFileSync, statSync } from 'node:fs';
import { assertPrivateFile } from './private-file.js';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { z } from 'zod';
import { agentIdSchema } from './agent-profiles.js';
import { imagesSchema } from './image-input.js';

export const defaultComparisonRoutes = ['bailian-qwen-max', 'bailian-deepseek-pro', 'deepseek-direct-pro'] as const;
export const routeIdSchema = z.enum([...defaultComparisonRoutes, 'deepseek-direct-flash', 'bailian-deepseek-flash']);
export type RouteId = z.infer<typeof routeIdSchema>;
export type Route = {
  id: string;
  source: string;
  account: 'company' | 'personal';
  model: string;
  baseURL: string;
  credential: 'BAILIAN_API_KEY' | 'DEEPSEEK_API_KEY' | 'ARK_API_KEY' | 'COMMERCE_BAILIAN_API_KEY';
  thinkingFormat: 'bailian' | 'deepseek';
  imageInput: boolean;
};

export function baseURL(value: string, provider: 'bailian' | 'deepseek'): string {
  const url = new URL(value);
  const allowed =
    provider === 'deepseek'
      ? url.hostname === 'api.deepseek.com'
      : url.hostname === 'dashscope.aliyuncs.com' ||
        /^[a-zA-Z0-9-]+\.cn-beijing\.maas\.aliyuncs\.com$/.test(url.hostname);
  if (!allowed || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('MODEL_ENDPOINT_NOT_ALLOWED');
  }
  return value.replace(/\/$/, '');
}

export function configuredRoutes(): Route[] {
  const bailian = baseURL(
    process.env.BAILIAN_BASE_URL ?? 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    'bailian',
  );
  const direct = baseURL(process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com', 'deepseek');
  return [
    {
      id: 'bailian-qwen-max',
      source: 'bailian',
      account: 'company',
      model: 'qwen3.8-max',
      imageInput: true,
      baseURL: bailian,
      credential: 'BAILIAN_API_KEY',
      thinkingFormat: 'bailian',
    },
    {
      id: 'bailian-deepseek-pro',
      source: 'bailian',
      account: 'company',
      model: 'deepseek-v4-pro-0813',
      imageInput: false,
      baseURL: bailian,
      credential: 'BAILIAN_API_KEY',
      thinkingFormat: 'bailian',
    },
    {
      id: 'deepseek-direct-pro',
      source: 'deepseek-direct',
      account: 'personal',
      model: 'deepseek-v4-pro',
      imageInput: false,
      baseURL: direct,
      credential: 'DEEPSEEK_API_KEY',
      thinkingFormat: 'deepseek',
    },
    {
      id: 'deepseek-direct-flash',
      source: 'deepseek-direct',
      account: 'personal',
      model: 'deepseek-flash',
      imageInput: false,
      baseURL: direct,
      credential: 'DEEPSEEK_API_KEY',
      thinkingFormat: 'deepseek',
    },
    {
      id: 'bailian-deepseek-flash',
      source: 'bailian',
      account: 'company',
      model: 'deepseek-v4.1-flash',
      imageInput: false,
      baseURL: bailian,
      credential: 'BAILIAN_API_KEY',
      thinkingFormat: 'bailian',
    },
  ];
}

function privateEnv(path: string): Record<string, string> {
  const expanded = path.startsWith('~/') ? resolve(homedir(), path.slice(2)) : resolve(path);
  try {
    statSync(expanded);
  } catch {
    return {};
  }
  assertPrivateFile(expanded, 'CREDENTIALS_FILE_PERMISSIONS');
  const values: Record<string, string> = {};
  for (const [name, value] of Object.entries(parseEnv(readFileSync(expanded, 'utf8')))) {
    if (typeof value === 'string') values[name] = value;
  }
  return values;
}

export function credentialFor(route: Route): string {
  const environmentKey = process.env[route.credential];
  if (environmentKey) return environmentKey;
  if (route.credential === 'COMMERCE_BAILIAN_API_KEY') throw new Error('MODEL_CREDENTIAL_MISSING');
  const configuredFile = route.credential === 'BAILIAN_API_KEY'
    ? process.env.SCRM_SECRETS_FILE : process.env.SCRM_RELAY_SECRETS_FILE;
  if (process.env.NODE_ENV === 'production') {
    if (configuredFile === undefined) throw new Error('MODEL_CREDENTIAL_MISSING');
    if (!configuredFile.trim() || configuredFile.includes('\0') || !isAbsolute(configuredFile))
      throw new Error('CREDENTIALS_CONFIG_INVALID');
  }
  const file = configuredFile ?? (route.credential === 'BAILIAN_API_KEY'
    ? '~/.config/scrm-agent-runtime/secrets.env' : '~/.codex/skills/ai-relay/secrets.env');
  let key: string | undefined;
  try { key = privateEnv(file)[route.credential]; }
  catch (error) {
    if (error instanceof Error && error.message === 'CREDENTIALS_FILE_PERMISSIONS') throw error;
    throw new Error('MODEL_CREDENTIAL_MISSING');
  }
  if (!key) throw new Error('MODEL_CREDENTIAL_MISSING');
  return key;
}

export function publicRoutes() {
  return configuredRoutes().map(route => {
    let configured = false;
    try {
      configured = Boolean(credentialFor(route));
    } catch {
      /* 不公开密钥文件或异常详情。 */
    }
    return {
      id: route.id,
      source: route.source,
      account: route.account,
      model: route.model,
      imageInput: route.imageInput,
      configured,
    };
  });
}

const baseQaRequestSchema = z
  .object({
    agentId: agentIdSchema.default('teacher-twin'),
    question: z.string().trim().min(1).max(4000),
    images: imagesSchema,
    routeId: routeIdSchema.default(() => routeIdSchema.parse(process.env.SCRM_QA_DEFAULT_ROUTE ?? 'bailian-qwen-max')),
    fallbackRouteId: routeIdSchema.optional(),
    referenceText: z.string().max(12000).default(''),
    history: z
      .array(
        z.discriminatedUnion('role', [
          z
            .object({ role: z.literal('user'), content: z.string().trim().min(1).max(4000), images: imagesSchema })
            .strict(),
          z.object({ role: z.literal('assistant'), content: z.string().trim().min(1).max(4000) }).strict(),
        ]),
      )
      .max(12)
      .default([]),
    thinking: z.boolean().default(false),
    temperature: z.number().min(0).max(2).default(0.2),
    maxOutputTokens: z.number().int().min(64).max(2048).default(512),
    timeoutMs: z.number().int().min(1000).max(60000).default(60000),
  })
  .strict();

function validateQaInput(input: Omit<z.infer<typeof baseQaRequestSchema>, 'agentId'>, ctx: z.RefinementCtx) {
  const count =
    input.images.length +
    input.history.reduce((sum, message) => sum + (message.role === 'user' ? message.images.length : 0), 0);
  if (count > 4) ctx.addIssue({ code: 'custom', message: '含历史在内最多4张图片', path: ['images'] });
  if (input.fallbackRouteId === input.routeId)
    ctx.addIssue({ code: 'custom', message: '备用路由必须不同于首选路由', path: ['fallbackRouteId'] });
  if (
    input.question.length + input.referenceText.length + input.history.reduce((sum, m) => sum + m.content.length, 0) >
    24000
  ) {
    ctx.addIssue({ code: 'custom', message: '输入总长度不能超过24000字符' });
  }
}

export const qaRequestSchema = baseQaRequestSchema.superRefine(validateQaInput);
export const platformQaRequestSchema = baseQaRequestSchema
  .extend({ agentId: z.enum(['teacher-twin', 'teacher-assistant', 'ai-2-1']) })
  .superRefine(validateQaInput);
export type QaRequest = z.infer<typeof qaRequestSchema>;
