import { createHash } from 'node:crypto';
import { z } from 'zod';
import { courseSkillInstructions, teacherSkillStateInstructions } from './course-skills.js';
import { courseToolInstructions } from './course-tools.js';
import { planEntitlementInstructions } from './plan-entitlement-catalog.js';
import { loadPrompt } from './prompt.js';

export const agentIdSchema = z.enum(['teacher-twin', 'teacher-assistant']);
export type AgentId = z.infer<typeof agentIdSchema>;
const definitions = [
  {
    id: 'teacher-twin' as const,
    name: '学员答疑助手',
    description: '面向学员，先核对课程、作业和素材，再用老师的口吻和教学方式起草答复。',
    promptVersion: 'teacher-twin-v0.10-company-context',
    promptFile: 'teacher-twin.v0.9.md',
    audience: 'learner' as const,
    maxSteps: 6,
  },
  {
    id: 'teacher-assistant' as const,
    name: '老师工作助手',
    description: '面向老师的内部查询与信息整理：可查本地抖音宠物课程快照；学员个人档案和进度仍待Java接入。',
    promptVersion: 'teacher-assistant-v0.7-company-context',
    promptFile: 'teacher-assistant.v0.2.md',
    audience: 'teacher' as const,
    maxSteps: 6,
  },
];
export const agentProfiles = definitions.map(profile => {
  const rolePrompt = loadPrompt(profile.promptFile);
  const baseInstructions =
    profile.audience === 'learner'
      ? rolePrompt
      : rolePrompt +
        courseToolInstructions +
        '\n\n' +
        courseSkillInstructions +
        '\n\n' +
        teacherSkillStateInstructions +
        '\n\n' +
        loadPrompt('image-input.v0.1.md');
  const instructions =
    baseInstructions + '\n\n' + planEntitlementInstructions.trim() + '\n\n' + loadPrompt('company-context.v0.1.md');
  return { ...profile, instructions, promptSha256: createHash('sha256').update(instructions).digest('hex') };
});
export function agentProfile(id: AgentId) {
  return agentProfiles.find(profile => profile.id === id)!;
}
