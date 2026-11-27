'use client';
import { ArrowLeft, Check, MessageSquare, LoaderCircle } from 'lucide-react';
import Link from 'next/link';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
export default function DesignSystem() {
  return (
    <main className="mx-auto max-w-4xl space-y-10 p-6 sm:p-12">
      <Button variant="ghost" asChild>
        <Link href="/">
          <ArrowLeft />
          返回评测台
        </Link>
      </Button>
      <header className="space-y-3">
        <Badge variant="outline">Next.js · shadcn/ui · Zinc</Badge>
        <h1 className="text-3xl font-semibold tracking-tight">生命周期评测 · 组件规范</h1>
        <p className="text-muted-foreground text-sm leading-7">
          这里直接使用评测台的主题变量与组件。对话负责阅读，详情负责核查，单步按钮负责推进测试。
        </p>
      </header>
      <section className="space-y-4">
        <h2 className="text-lg font-semibold">颜色与表面</h2>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {['background', 'primary', 'secondary', 'muted'].map(t => (
            <div key={t}>
              <div className="h-20 rounded-lg border" style={{ background: `var(--${t})` }} />
              <p className="text-muted-foreground mt-2 text-xs">{t}</p>
            </div>
          ))}
        </div>
      </section>
      <section className="space-y-4">
        <h2 className="text-lg font-semibold">按钮层级与状态</h2>
        <div className="flex flex-wrap gap-3">
          <Button>执行下一步</Button>
          <Button variant="outline">导出记录</Button>
          <Button variant="ghost">取消</Button>
          <Button disabled>
            <LoaderCircle className="animate-spin" />
            正在执行
          </Button>
          <Button variant="destructive">删除</Button>
        </div>
        <div className="flex gap-2">
          <Badge>进行中</Badge>
          <Badge variant="secondary">
            <Check />
            已保存
          </Badge>
          <Badge variant="outline">标准 SOP</Badge>
          <Badge variant="destructive">需修改</Badge>
        </div>
      </section>
      <section className="grid gap-6 sm:grid-cols-2">
        <div className="space-y-4">
          <h2 className="text-lg font-semibold">表单与反馈</h2>
          <Label htmlFor="sample-search">搜索对话</Label>
          <Input id="sample-search" placeholder="搜索学员问题或 AI 回复…" />
          <Label htmlFor="sample-note">复核说明</Label>
          <Textarea id="sample-note" placeholder="记录本轮的复核意见" />
          <p className="text-muted-foreground text-xs">说明随当前事件保存，失败时保留输入。</p>
        </div>
        <div className="space-y-4">
          <h2 className="text-lg font-semibold">加载与空数据</h2>
          <Skeleton className="h-6 w-2/3" />
          <Skeleton className="h-24 w-full" />
          <div className="text-muted-foreground rounded-lg border p-6 text-center text-sm">
            <MessageSquare className="mx-auto mb-3 size-5" />
            本批次尚无回复
          </div>
        </div>
      </section>
      <section className="space-y-4">
        <h2 className="text-lg font-semibold">详情与弹窗</h2>
        <Tabs defaultValue="memory">
          <TabsList>
            <TabsTrigger value="memory">记忆</TabsTrigger>
            <TabsTrigger value="review">复核</TabsTrigger>
          </TabsList>
          <TabsContent value="memory" className="py-4 text-sm">
            只展示选中事件当时的记忆与来源。
          </TabsContent>
          <TabsContent value="review" className="py-4 text-sm">
            业务复核与接口执行结果分别记录。
          </TabsContent>
        </Tabs>
        <Dialog>
          <DialogTrigger asChild>
            <Button variant="outline">查看弹窗</Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>学员截图</DialogTitle>
              <DialogDescription>使用同一套 Radix 对话框，支持 Esc 关闭与焦点恢复。</DialogDescription>
            </DialogHeader>
          </DialogContent>
        </Dialog>
      </section>
      <section className="space-y-3">
        <h2 className="text-lg font-semibold">排版</h2>
        <p className="text-[15px] leading-7">
          学员消息与助教 SOP 保留原换行，长内容自然换行。主正文保持可读行长，不通过缩小字号塞入面板。
        </p>
        <p className="text-muted-foreground text-xs leading-6">时间、来源与版本使用次级文字；重要状态有文字说明。</p>
      </section>
    </main>
  );
}
