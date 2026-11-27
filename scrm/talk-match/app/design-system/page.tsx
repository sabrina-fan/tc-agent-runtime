import { MessageSquare, Search } from 'lucide-react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';

export default function DesignSystem() {
  return (
    <main className="mx-auto grid max-w-3xl gap-8 px-6 py-10">
      <header className="grid gap-3">
        <Link href="/" className="w-fit text-sm text-muted-foreground hover:underline">返回话术匹配</Link>
        <h1 className="text-2xl font-semibold">话术匹配设计规范</h1>
        <p className="text-sm text-muted-foreground">以 4 像素为间距基数，常用 8、12、16、24、32 像素。正文 14 像素，行高 1.65。</p>
      </header>
      <section className="grid gap-3" aria-labelledby="palette">
        <h2 id="palette" className="text-base font-semibold">颜色与表面</h2>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-lg border bg-background p-4 text-sm">白色 · 表面</div>
          <div className="rounded-lg border bg-secondary p-4 text-sm">浅灰 · 侧栏</div>
          <div className="rounded-lg bg-primary p-4 text-sm text-primary-foreground">深灰 · 主操作</div>
          <div className="rounded-lg border border-hit-border bg-hit p-4 text-sm">琥珀 · 命中消息</div>
        </div>
      </section>
      <section className="grid gap-3" aria-labelledby="controls">
        <h2 id="controls" className="text-base font-semibold">表单与操作</h2>
        <label className="text-sm font-medium" htmlFor="example">学员问题</label>
        <Textarea id="example" placeholder="例如：下班晚能补看回放吗？" />
        <div className="flex flex-wrap gap-2">
          <Button type="button"><Search aria-hidden="true" />查相似话术</Button>
          <Button type="button" variant="outline"><MessageSquare aria-hidden="true" />查看原会话</Button>
          <Button type="button" disabled>检索中</Button>
        </div>
      </section>
      <section className="grid gap-3" aria-labelledby="feedback">
        <h2 id="feedback" className="text-base font-semibold">结果与反馈</h2>
        <div className="rounded-lg border border-hit-border bg-hit p-4 text-sm">老师 · 命中消息</div>
        <Skeleton className="h-12 w-full" />
        <p className="rounded-lg border bg-background p-4 text-sm text-muted-foreground">没有找到相关话术，试试补充课程或具体问题。</p>
        <p className="rounded-lg border border-destructive/30 p-4 text-sm text-destructive">检索暂时不可用，请重试。</p>
      </section>
    </main>
  );
}
