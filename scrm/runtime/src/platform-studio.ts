import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { Agent } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { InMemoryStore } from '@mastra/core/storage';
import { createNodeServer } from '@mastra/deployer/server';
import { z } from 'zod';
import { agentProfiles } from './agent-profiles.js';
import { createPlatformStudioModel } from './platform-studio-model.js';
import { createStudioMemory } from './studio-memory.js';

const config = z
  .object({
    SCRM_PLATFORM_STUDIO_PORT: z.coerce.number().int().min(12000).max(15999).default(12083),
    SCRM_STUDIO_PLATFORM_URL: z.string().default('http://127.0.0.1:12082'),
    SCRM_STUDIO_PLATFORM_TOKEN_FILE: z.string().min(1),
  })
  .parse(process.env);

const fd = openSync(config.SCRM_STUDIO_PLATFORM_TOKEN_FILE, 'r');
let token: string;
try {
  const file = fstatSync(fd);
  if (!file.isFile() || (file.mode & 0o077) !== 0 || file.size > 512)
    throw new Error('STUDIO_PLATFORM_TOKEN_FILE_INVALID');
  token = readFileSync(fd, 'utf8').trim();
} finally {
  closeSync(fd);
}
process.env.MASTRA_AUTO_DETECT_URL = 'true';
process.env.MASTRA_HIDE_CLOUD_CTA = 'true';
process.env.MASTRA_TELEMETRY_DISABLED = '1';
process.env.MASTRA_AGENT_SIGNALS = 'false';

const profiles = [
  ...agentProfiles.map(({ id, name, description }) => ({ id, name, description })),
  {
    id: 'ai-2-1' as const,
    name: '2-1 历史案例问答',
    description: '检索历史案例，按来源生成老师可见的答复。',
  },
];
const agents = Object.fromEntries(
  profiles.map(profile => [
    profile.id,
    new Agent({
      ...profile,
      instructions: '根据当前问题和会话上下文提供答复。',
      model: createPlatformStudioModel(profile.id, config.SCRM_STUDIO_PLATFORM_URL, token),
      memory: createStudioMemory(profile.id),
      maxRetries: 0,
      maxProcessorRetries: 0,
      defaultOptions: { maxSteps: 1, modelSettings: Object.assign({ maxRetries: 0 },
        { forceGenerate: true, chatWithGenerate: true, chatWithNetwork: false, chatWithLegacyStream: false }) },
    }),
  ]),
);

const chatPath =
  /^\/api\/agents\/(?:teacher-twin|teacher-assistant|ai-2-1)\/(?:stream|stream-until-idle|generate)(?:\/vnext)?$/u;
const abortPath = /^\/api\/agents\/(?:teacher-twin|teacher-assistant|ai-2-1)\/runs\/[\w-]+\/abort$/u;
const threadPath = /^\/api\/memory\/threads(?:\/[^/]+)?$/u;
const mastra = new Mastra({
  agents,
  storage: new InMemoryStore({ id: 'scrm-platform-studio' }),
  logger: false,
  server: {
    host: '127.0.0.1',
    port: config.SCRM_PLATFORM_STUDIO_PORT,
    cors: false,
    middleware: [
      {
        path: '/*',
        handler: async (c, next) => {
          const path = c.req.path;
          if (/^\/(?:history|api\/(?:ai\/v1|internal|observability))(?:\/|$)/u.test(path)) {
            return c.json({ code: 'NOT_FOUND' }, 404);
          }
          if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
            const origin = c.req.header('origin');
            const expectedHost = c.req.header('host');
            if (origin && origin !== `http://${expectedHost}` && origin !== `https://${expectedHost}`) {
              return c.json({ code: 'ORIGIN_NOT_ALLOWED' }, 403);
            }
            if (
              !((c.req.method === 'POST' && (chatPath.test(path) || abortPath.test(path))) || threadPath.test(path))
            ) {
              return c.json({ code: 'NOT_FOUND' }, 404);
            }
            if (chatPath.test(path)) {
              const body = await c.req.raw
                .clone()
                .json()
                .catch(() => null);
              if (!body || body.model != null) {
                return c.json({ code: 'INVALID_REQUEST', message: '试聊使用中台配置的模型。' }, 400);
              }
            }
          }
          await next();
        },
      },
    ],
  },
});

await createNodeServer(mastra, { tools: {}, studio: true, isDev: false });
console.log(
  JSON.stringify({
    service: 'scrm-platform-studio',
    port: config.SCRM_PLATFORM_STUDIO_PORT,
    agents: profiles.map(p => p.id),
  }),
);
