ARG NODE_IMAGE=node:24.11.1-bookworm-slim
FROM ${NODE_IMAGE} AS libraries

WORKDIR /app
COPY . .
RUN corepack enable
RUN pnpm install --filter '@tongchong/scrm-runtime...' --filter '@internal/playground...' --ignore-scripts --frozen-lockfile \
    && MASTRA_OFFLINE=1 TURBO_TELEMETRY_DISABLED=1 pnpm turbo build --output-logs=errors-only --concurrency=2 \
        --filter @mastra/core --filter @mastra/libsql --filter @mastra/duckdb \
        --filter @mastra/observability --filter @mastra/langfuse \
        --filter @mastra/deployer --filter @mastra/memory --filter @mastra/pg

FROM libraries AS bundle
# Resolve production dependencies from the same lockfile into the workspace's
# virtual store. Keep the download cache outside the files copied to runtime.
RUN find /app -type d -name node_modules -prune -exec rm -rf {} + \
    && pnpm --config.enable-global-virtual-store=false \
       install --filter-prod '@tongchong/scrm-runtime...' --prod --ignore-scripts --frozen-lockfile

# Preserve the relative paths of workspace links while omitting the unrelated
# monorepo packages and all builder-only files at its root.
RUN node <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = '/app';
const bundle = '/runtime-bundle';
const pending = ['scrm/runtime'];
const workspaces = new Set();

function entries(directory) {
  return fs.existsSync(directory) ? fs.readdirSync(directory, { withFileTypes: true }) : [];
}

function queueWorkspace(link) {
  if (!fs.existsSync(link)) return;
  const target = path.relative(root, fs.realpathSync(link));
  if (target && !target.startsWith('..') && !target.split(path.sep).includes('node_modules')) {
    pending.push(target);
  }
}

while (pending.length) {
  const workspace = pending.pop();
  if (workspaces.has(workspace)) continue;
  workspaces.add(workspace);
  const deps = path.join(root, workspace, 'node_modules');
  for (const entry of entries(deps)) {
    if (entry.isSymbolicLink()) queueWorkspace(path.join(deps, entry.name));
    if (entry.isDirectory() && entry.name.startsWith('@')) {
      const scope = path.join(deps, entry.name);
      for (const item of entries(scope)) {
        if (item.isSymbolicLink()) queueWorkspace(path.join(scope, item.name));
      }
    }
  }
}

fs.mkdirSync(bundle);
execFileSync('cp', ['-a', '--parents', 'node_modules', ...workspaces, bundle], { cwd: root });

function linkModule(name, directory) {
  const modulePath = path.join(bundle, 'node_modules', name);
  if (fs.existsSync(modulePath)) return;
  if (fs.lstatSync(modulePath, { throwIfNoEntry: false })) fs.unlinkSync(modulePath);
  fs.mkdirSync(path.dirname(modulePath), { recursive: true });
  fs.symlinkSync(path.relative(path.dirname(modulePath), directory), modulePath);
}

// A workspace's production install can omit a peer that is also its dev
// dependency. Expose the same runtime dependencies to the copied workspaces.
for (const workspace of workspaces) {
  const directory = path.join(bundle, workspace);
  fs.rmSync(path.join(directory, '.turbo'), { recursive: true, force: true });
  const { name } = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
  if (workspace !== 'scrm/runtime') linkModule(name, directory);
}
const runtime = path.join(bundle, 'scrm/runtime');
const { dependencies } = JSON.parse(fs.readFileSync(path.join(runtime, 'package.json'), 'utf8'));
for (const name of Object.keys(dependencies)) {
  const resolved = path.join(runtime, 'node_modules', name);
  if (!fs.existsSync(resolved)) throw new Error(`Missing production dependency: ${name}`);
  linkModule(name, resolved);
}
fs.rmSync(path.join(runtime, 'platform.Dockerfile'));
fs.rmSync(path.join(runtime, 'platform.Dockerfile.dockerignore'));

// 运行镜像只保留构建产物：框架包的 src 与 source map 不参与运行。
// 注意 scrm/runtime 自身由 tsx 从 src 启动，不能删除其 src。
for (const workspace of workspaces) {
  if (workspace.startsWith('packages/')) {
    fs.rmSync(path.join(bundle, workspace, 'src'), { recursive: true, force: true });
  }
}
execFileSync('sh', ['-c', "find /runtime-bundle -type f -name '*.map' -delete"]);
NODE

FROM libraries AS playground
RUN MASTRA_OFFLINE=1 TURBO_TELEMETRY_DISABLED=1 pnpm turbo build --output-logs=errors-only --concurrency=2 \
       --filter @internal/playground

FROM ${NODE_IMAGE} AS runtime
ARG VCS_REF
LABEL org.opencontainers.image.revision=$VCS_REF
ENV NODE_ENV=production MASTRA_TELEMETRY_DISABLED=1 MASTRA_OFFLINE=1
WORKDIR /app/scrm/runtime
COPY --from=bundle --chown=node:node /runtime-bundle/ /app/
COPY --from=libraries --chown=node:node /app/scrm/course-skills/skills/ /app/scrm/course-skills/skills/
USER node

FROM runtime AS studio
COPY --from=playground --chown=node:node /app/packages/playground/dist/ /app/packages/playground/dist/
ENV MASTRA_STUDIO_PATH=/app/packages/playground/dist
CMD ["node", "--import", "tsx", "src/platform-studio.ts"]

FROM studio AS management
CMD ["node", "--import", "tsx", "src/studio-server.ts"]

FROM runtime AS platform
CMD ["node", "--import", "tsx", "src/platform-server.ts"]
