import type { KnowledgeGraphResponse } from '@mastra/client-js';
import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { PageLayout } from '@mastra/playground-ui/components/PageLayout';
import { PermissionDenied } from '@mastra/playground-ui/domains/auth/components/permission-denied';
import { SessionExpired } from '@mastra/playground-ui/domains/auth/components/session-expired';
import { KnowledgePageExplorer } from '@mastra/playground-ui/domains/knowledge/components/KnowledgePageExplorer';
import type {
  KnowledgeExplorerSource,
  KnowledgeExplorerView,
} from '@mastra/playground-ui/domains/knowledge/components/KnowledgePageExplorer';
import { is401UnauthorizedError, is403ForbiddenError, is404NotFoundError } from '@mastra/playground-ui/utils/errors';
import { useEffect, useMemo, useRef } from 'react';
import { useSearchParams } from 'react-router';
import { PageBreadcrumbs } from '@/components/ui/page-breadcrumbs';
import {
  useKnowledgeActivity,
  useKnowledgeInstances,
  useKnowledgeLiveUpdates,
  useKnowledgePage,
  useKnowledgePageGraph,
  useKnowledgeSearch,
  useKnowledgeTreeLevels,
} from '@/domains/knowledge/use-studio-knowledge';
import { navCrumb } from '@/domains/navigation/crumbs';

import { ScrmRag, useLocalRagOverview } from './scrm-rag';
const crumbs = [navCrumb('/knowledge')];

export default function KnowledgePage() {
  const overview = useLocalRagOverview();
  if (overview.isPending) return <Shell><p>正在加载知识库…</p></Shell>;
  if (overview.isError) return <Shell><p role="alert">本地 RAG 服务暂不可用</p></Shell>;
  return overview.data ? <ScrmRag overview={overview.data}/> : <FrameworkKnowledgePage/>;
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <PageLayout breadcrumbs={<PageBreadcrumbs crumbs={crumbs} />}>
      <h1 className="sr-only">知识库</h1>
      {children}
    </PageLayout>
  );
}

function Explorer({
  knowledgeKey,
  live,
  graph,
}: {
  knowledgeKey: string;
  live: boolean;
  graph: KnowledgeGraphResponse;
}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedPageId = searchParams.get('page');
  const requestedView = searchParams.get('view');
  // A `?page=` link without a view opens the page.
  const view: KnowledgeExplorerView =
    requestedView === 'graph' || requestedView === 'page' || requestedView === 'tree'
      ? requestedView
      : selectedPageId
        ? 'page'
        : 'tree';
  const source = useMemo<KnowledgeExplorerSource>(
    () => ({
      usePage: (pageId, noteCursor) => useKnowledgePage(knowledgeKey, live, pageId, noteCursor),
      useSearch: query => useKnowledgeSearch(knowledgeKey, query),
      useTreeLevels: requests => useKnowledgeTreeLevels(knowledgeKey, live, requests),
      useActivity: pageId => useKnowledgeActivity(knowledgeKey, live, pageId),
    }),
    [knowledgeKey, live],
  );
  // Opening a page sets `page` then `view` in one tick. react-router builds each update from the params of
  // the last render, so the changes are merged here until the URL catches up.
  const pending = useRef<URLSearchParams | null>(null);
  useEffect(() => {
    pending.current = null;
  }, [searchParams]);
  // A null value drops the param: an empty-canvas click clears `page`.
  const update = (name: string, value: string | null) => {
    const next = new URLSearchParams(pending.current ?? searchParams);
    if (value === null) next.delete(name);
    else next.set(name, value);
    pending.current = next;
    setSearchParams(next);
  };
  return (
    <KnowledgePageExplorer
      graph={graph}
      source={source}
      selectedPageId={selectedPageId}
      onSelect={pageId => update('page', pageId)}
      view={view}
      onViewChange={next => update('view', next)}
    />
  );
}

function FrameworkKnowledgePage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const instances = useKnowledgeInstances();
  const knowledgeKey = searchParams.get('instance') ?? instances.data?.[0]?.key;
  const live = useKnowledgeLiveUpdates(knowledgeKey);
  const graph = useKnowledgePageGraph(knowledgeKey, live);

  const error = instances.error ?? graph.error;
  if (error && is401UnauthorizedError(error)) {
    return (
      <Shell>
        <SessionExpired variant="fill" />
      </Shell>
    );
  }
  if (error && is403ForbiddenError(error)) {
    return (
      <Shell>
        <PermissionDenied variant="fill" resource="knowledge" />
      </Shell>
    );
  }
  // The Knowledge routes are opt-in, so a server that has not registered them 404s. A failed refetch
  // with instances already loaded keeps the explorer, like a failed graph poll does.
  if (instances.error && !instances.data && is404NotFoundError(instances.error)) {
    return (
      <Shell>
        <EmptyState
          variant="fill"
          titleSlot="知识库浏览尚未启用"
          descriptionSlot="当前服务尚未注册框架知识浏览路由。该页面不等于独立RAG知识库；请确认服务端接入配置后重新加载。"
        />
      </Shell>
    );
  }
  if (instances.error && !instances.data) {
    return (
      <Shell>
        <EmptyState
          tone="error"
          variant="fill"
          titleSlot="知识库加载失败"
          descriptionSlot={instances.error.message}
        />
      </Shell>
    );
  }
  if (instances.data && instances.data.length === 0) {
    return (
      <Shell>
        <EmptyState
          variant="fill"
          titleSlot="暂无知识库实例"
          descriptionSlot="请在服务端配置框架知识库实例；独立RAG需要使用本地RAG入口。"
        />
      </Shell>
    );
  }

  return (
    <Shell>
      <div className="flex h-full min-h-0 flex-1 flex-col gap-3">
        {instances.data && instances.data.length > 1 ? (
          <select
            aria-label="知识库实例"
            className="text-ui-md h-8 w-fit rounded border border-border bg-card px-2"
            value={knowledgeKey}
            onChange={event => setSearchParams(new URLSearchParams({ instance: event.target.value }))}
          >
            {instances.data.map(instance => (
              <option key={instance.key} value={instance.key}>
                {instance.key}
              </option>
            ))}
          </select>
        ) : null}
        {!knowledgeKey || graph.isPending ? (
          <p className="text-ui-md p-4 text-muted-foreground">正在加载知识库…</p>
        ) : !graph.data ? (
          <EmptyState
            tone="error"
            variant="fill"
            titleSlot="知识库加载失败"
            descriptionSlot={graph.error?.message}
          />
        ) : graph.data.pages.length === 0 ? (
          <EmptyState
            variant="fill"
            titleSlot="暂无知识页面"
            descriptionSlot="框架知识库尚无页面或笔记。资料整理和正式发布是不同步骤。"
          />
        ) : (
          <Explorer knowledgeKey={knowledgeKey} live={live} graph={graph.data} />
        )}
      </div>
    </Shell>
  );
}
