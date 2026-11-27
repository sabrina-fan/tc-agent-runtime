import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LocalFilesystem, Workspace } from '@mastra/core/workspace';

const workspaces = new Map<string, Workspace>();

export function courseSkillsRoot() {
  if (process.env.SCRM_COURSE_SKILLS_ROOT) return resolve(process.env.SCRM_COURSE_SKILLS_ROOT);
  return process.env.SCRM_RUNTIME_ROOT
    ? resolve(process.env.SCRM_RUNTIME_ROOT, '../course-skills/skills')
    : fileURLToPath(new URL('../../course-skills/skills/', import.meta.url));
}

export function getCourseSkillsWorkspace(root = courseSkillsRoot()) {
  const location = resolve(root);
  let workspace = workspaces.get(location);
  if (!workspace) {
    workspace = new Workspace({
      id: 'scrm-course-skills',
      name: '抖音宠物课程教学技能',
      filesystem: new LocalFilesystem({ basePath: location, readOnly: true, contained: true }),
      skills: ['.'],
      tools: { enabled: false },
      checkSkillFileMtime: true,
    });
    workspaces.set(location, workspace);
  }
  return workspace;
}

// Only teaching content contributes to this version; private inputs, evals and
// human-facing readmes are outside the model's content fingerprint.
export function courseSkillsMetadata(root = courseSkillsRoot()) {
  const roots = existsSync(resolve(root, 'SKILL.md'))
    ? [resolve(root)]
    : readdirSync(root, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && existsSync(resolve(root, entry.name, 'SKILL.md')))
        .map(entry => resolve(root, entry.name));
  return roots.sort().map(directory => {
    const source = readFileSync(resolve(directory, 'SKILL.md'), 'utf8');
    const hash = createHash('sha256');
    const include = (relativePath: string) => {
      hash.update(relativePath + '\0').update(readFileSync(resolve(directory, relativePath)));
    };
    include('SKILL.md');
    for (const section of ['references', 'assets']) {
      const sectionPath = resolve(directory, section);
      if (!existsSync(sectionPath)) continue;
      for (const entry of readdirSync(sectionPath, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        if (entry.isFile()) include(`${section}/${entry.name}`);
      }
    }
    return {
      name: /^name:\s*["']?([^\s"']+)/m.exec(source)?.[1] ?? 'unknown',
      version: /^\s*version:\s*["']?([^\s"']+)/m.exec(source)?.[1] ?? null,
      sha256: hash.digest('hex'),
    };
  });
}

export const courseSkillToolNames = ['skill', 'skill_read', 'skill_search'] as const;

export const courseSkillInstructions = `
你有课程教学技能目录。当前课程平台为抖音；本课问题未另说平台时按抖音处理，不重复询问平台。明确询问小红书等其他平台的操作时，不加载此抖音技能，不把抖音的养号、标签、橱窗或带货逻辑套用到其他平台。内部课程标识只用于业务关联，不是教学方法；学员答复使用课程主题或课名，不主动使用内部代号。学员问目录覆盖的教学方法、账号起步、昵称简介头像背景如何做，或老师要求按这些方法辅导/点评时，先用skill加载对应技能，再按需用skill_read读取参考资料与准备单。不要只凭技能名称猜教学内容，也不把所有参考资料一次读入。
学员引用某课的具体要求、数字或建议并请你解释或核对时，也先加载该课技能并读取相关资料。通用提醒不能替代对课件具体要求的核对。
教学技能负责“怎么做、怎么改”；课表工具负责“实际安排了什么、哪天交什么、有哪些已配置资料”。只是提到第一课来问昵称怎么写，不需要查询排期；询问某班某天的课名、作业、素材或截止时间时仍先查课表。教学文件不能覆盖查到的课表、个人状态或资料权限。
问候、一般情绪回应和与本技能无关的投放/剪辑问题不加载本技能。技能只提供当前范围内的教学，不扩成其他课程的专业指导。
给学员直接的建议和下一步，不主动介绍知识整理、模板性质、文件开发或评审过程，不输出内部工具名和技能文件路径。资源缺失、权限未知或动作无法完成时，只说明影响本次请求的实际限制。全局身份、禁限、权限和发送规则继续优先。
`;

export const teacherSkillStateInstructions = `
教学技能和课程资料不提供某个学员的完成或提交状态。整理指导建议时，区分“明确已完成”“明确未完成”和“完成情况未提供”：只有学员明确说明没做/未交，或可信业务结果确认未完成，才能写“尚未完成”“还没提交”。仅有学习计划、课程内容或操作提问时，实际完成情况保持未知，不能把建议中的阶段写成学员当前事实。
`;
