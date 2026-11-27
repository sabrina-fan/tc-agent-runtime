# syntax=docker/dockerfile:1
ARG DEPENDENCY_IMAGE=local/scrm-platform:317af01f
ARG NODE_IMAGE=node:24.11.1-bookworm-slim
FROM ${DEPENDENCY_IMAGE} AS dependencies
USER root
# 在中间层导出白名单；最终镜像不继承旧应用层，也不携带旧 Runtime 源码。
RUN node --input-type=module <<'JS'
import fs from 'node:fs';
import path from 'node:path';
const root = '/app';
const output = '/lean-dependencies';
fs.mkdirSync(output);
const copy = (relative) => {
  const source = path.join(root, relative);
  if (!fs.existsSync(source)) return;
  const target = path.join(output, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(source, target, { recursive: true, verbatimSymlinks: true });
};
copy('node_modules');
function visit(relative = '') {
  const directory = path.join(root, relative);
  if (relative && fs.existsSync(path.join(directory, 'package.json'))) {
    if (relative === 'scrm/runtime') {
      copy(path.join(relative, 'node_modules'));
    } else if (relative !== 'packages/playground') {
      for (const item of ['package.json', 'dist', 'node_modules']) copy(path.join(relative, item));
    }
    return;
  }
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory() && !['node_modules', '.git', '.workbuddy', 'course-skills'].includes(entry.name)) {
      visit(path.join(relative, entry.name));
    }
  }
}
visit();
// /app 路径保持不变；pnpm 的 workspace 链接必须指向已导出的 package/dist，不能回落到源码。
function verifyWorkspaceLinks(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) verifyWorkspaceLinks(filename);
    else if (entry.isSymbolicLink()) {
      const original = path.join(root, path.relative(output, filename));
      const destination = path.resolve(path.dirname(original), fs.readlinkSync(filename));
      if (destination.startsWith(root + '/') && !destination.startsWith(root + '/node_modules/')) {
        const exported = path.join(output, path.relative(root, destination));
        if (!fs.existsSync(exported)) throw new Error('依赖 workspace 链接缺少导出目标：' + original);
      }
    }
  }
}
verifyWorkspaceLinks(output);
JS

FROM ${NODE_IMAGE} AS runtime
ARG VCS_REF
ARG BASE_REVISION
ARG DEPENDENCY_IMAGE_ID
ARG SOURCE_SHA256
ARG DEPENDENCY_MANIFEST_SHA256
LABEL org.opencontainers.image.revision=$VCS_REF \
      cn.tctazhuyi.release.base-revision=$BASE_REVISION \
      cn.tctazhuyi.release.dependency-image-id=$DEPENDENCY_IMAGE_ID \
      cn.tctazhuyi.release.source-sha256=$SOURCE_SHA256 \
      cn.tctazhuyi.release.dependency-manifest-sha256=$DEPENDENCY_MANIFEST_SHA256
ENV NODE_ENV=production MASTRA_TELEMETRY_DISABLED=1 MASTRA_OFFLINE=1
WORKDIR /app/scrm/runtime
COPY --from=dependencies --chown=node:node /lean-dependencies/ /app/
COPY --chown=node:node application/ /app/
COPY --chown=node:node release-manifest.json /app/release-manifest.json
USER node

FROM runtime AS platform
CMD ["node", "--import", "tsx", "src/platform-server.ts"]

FROM runtime AS studio
COPY --chown=node:node playground-dist/ /app/packages/playground/dist/
ENV MASTRA_STUDIO_PATH=/app/packages/playground/dist
CMD ["node", "--import", "tsx", "src/platform-studio.ts"]

FROM studio AS management
CMD ["node", "--import", "tsx", "src/studio-server.ts"]
