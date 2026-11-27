import type { Metadata } from 'next';
import './globals.css';
export const metadata: Metadata = {
  title: '学员答疑 · 评测工作台',
  icons: { icon: '/icon.svg' },
  description: '连续对话、标准 SOP 与逐步评测',
};
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
