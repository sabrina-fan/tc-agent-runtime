import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: '2-1 金牌话术匹配 · 同宠',
  description: '查找试听课历史话术，查看命中的原会话。',
};

export default function Layout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="zh-CN"><body>{children}</body></html>;
}
