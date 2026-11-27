import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Studio打包后import.meta所在目录会改变；启动脚本显式传入应用根目录。
export function loadPrompt(filename: string): string {
  const promptFile = process.env.SCRM_RUNTIME_ROOT
    ? resolve(process.env.SCRM_RUNTIME_ROOT, 'prompts', filename)
    : new URL(`../prompts/${filename}`, import.meta.url);
  return readFileSync(promptFile, 'utf8').trim();
}
