import { Agent } from '@mastra/core/agent';
import type { ToolsInput } from '@mastra/core/agent';
import { Mastra } from '@mastra/core/mastra';
import { z } from 'zod';
import { agentProfiles } from '../agent-profiles.js';
import { createConfiguredAgents } from '../agent-config.js';
import { courseSkillsMetadata, getCourseSkillsWorkspace } from '../course-skills.js';
import { createCourseTools } from '../course-tools.js';
import { createScrmGateway, studioProfileInstructions } from '../gateway.js';
import { createLocalUnifiedReplyTools } from '../unified-reply.js';
import { localStudioReplyContext } from '../unified-reply-model.js';
import { ImageInputError, imageLimits, messageImages } from '../image-input.js';
import { qualityApiRoutes } from '../quality-api.js';
import { ragStudioApiRoutes } from '../rag-studio-api.js';
import { qualityMastraConfig } from '../quality-storage.js';
import { createStudioMemory } from '../studio-memory.js';
import { unifiedReplyWorkflow } from '../unified-reply-workflow.js';
import { createUnifiedAuxiliaryTools } from '../unified-reply-tools.js';

// Local Studio defaults to the shared reply engine; explicit 0 retains legacy diagnostics.
const fourSourceRag = process.env.SCRM_FOUR_SOURCE_RAG !== '0';

const agents = Object.fromEntries(
  agentProfiles.map(profile => [
    profile.id,
    new Agent<typeof profile.id, ToolsInput>({
      id: profile.id,
      name: profile.name,
      description: profile.description,
      metadata: {
        audience: profile.audience,
        promptVersion: profile.promptVersion,
        promptSha256: profile.promptSha256,
        ...(fourSourceRag
          ? {
              replyEngine: 'unified-four-source-v1',
              sourceKeys: ['business-qa', 'coach-cases', 'operation-guides', 'business-docs'],
              imageInput: 'unsupported-explicit-error',
            }
          : { courseSkills: courseSkillsMetadata() }),
      },
      instructions: fourSourceRag ? studioProfileInstructions(profile) : profile.instructions,
      ...(fourSourceRag
        ? {
            tools: { ...createLocalUnifiedReplyTools(localStudioReplyContext(profile.id)), ...createUnifiedAuxiliaryTools('3-1') },
            workflows: { 'unified-four-source-reply': unifiedReplyWorkflow },
          }
        : {
            tools: createCourseTools(undefined, profile.audience),
            workspace: getCourseSkillsWorkspace(),
          }),
      memory: createStudioMemory(profile.id),
      model: 'scrm/company-bailian/qwen3.8-max',
      maxRetries: 0,
      maxProcessorRetries: 0,
      defaultOptions: {
        maxSteps: fourSourceRag ? 1 : profile.maxSteps,
        modelSettings: fourSourceRag
          ? Object.assign({ temperature: 0, maxOutputTokens: 1800, maxRetries: 0 },
            { forceGenerate: true, chatWithGenerate: true, chatWithNetwork: false, chatWithLegacyStream: false })
          : Object.assign({ temperature: 0.2, maxOutputTokens: 512, maxRetries: 0 },
            { forceGenerate: true, chatWithGenerate: true, chatWithNetwork: false, chatWithLegacyStream: false }),
      },
    }),
  ]),
);

// L2 配置驱动：agents.json 里声明的 Agent 在这里合并进来。
// 内置两个仍由 agentProfiles 构造，配置不能覆盖它们的 id；删掉这段即回到纯硬编码。
const studioAgents: Record<string, Agent> = {
  ...agents,
  ...createConfiguredAgents({ reservedIds: Object.keys(agents) }),
};

export const mastra = new Mastra({
  ...(await qualityMastraConfig()),
  agents: studioAgents,
  ...(fourSourceRag ? { workflows: { 'unified-four-source-reply': unifiedReplyWorkflow } } : {}),
  gateways: { scrm: createScrmGateway({ fourSourceRag }) },
  logger: false,
  server: {
    cors: false,
    middleware: [
      {
        path: '/*',
        handler: async (c, next) => {
          const origin = c.req.header('origin');
          if (origin && origin !== new URL(c.req.url).origin) return c.json({ code: 'ORIGIN_NOT_ALLOWED' }, 403);
          if (c.req.method === 'DELETE') return c.json({ code: 'QUALITY_EVIDENCE_DELETE_DISABLED' }, 403);
          if (c.req.method === 'POST' && /\/datasets\/scrm-(?:course|lesson-one)-[^/]+\/experiments$/u.test(c.req.path))
            return c.json({ code: 'USE_SCRM_QUALITY_ENTRY' }, 403);
          if (c.req.method === 'POST' && /\/agents\/[^/]+\/(?:generate|stream|chat)(?:\/|$)/u.test(c.req.path)) {
            const raw = await c.req.raw.clone().text();
            if (Buffer.byteLength(raw) > imageLimits.maxRequestBytes) return c.json({ code: 'BODY_TOO_LARGE' }, 413);
            try {
              messageImages(JSON.parse(raw));
            } catch (error) {
              return c.json({ code: error instanceof ImageInputError ? error.code : 'INVALID_REQUEST' }, 422);
            }
          }
          await next();
        },
      },
    ],
    apiRoutes: [...qualityApiRoutes({ fourSourceRag }), ...(fourSourceRag ? ragStudioApiRoutes() : [])],
    host: '127.0.0.1',
    port: z.coerce
      .number()
      .int()
      .min(12000)
      .max(15999)
      .parse(process.env.SCRM_STUDIO_PORT ?? 12083),
  },
});
