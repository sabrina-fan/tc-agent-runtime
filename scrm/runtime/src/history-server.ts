import { Mastra } from '@mastra/core/mastra';
import { createNodeServer } from '@mastra/deployer/server';
import { historyApiRoutes } from './history-api.js';

const mastra = new Mastra({
  logger: false,
  server: {
    host: '127.0.0.1',
    port: 12119,
    cors: false,
    apiRoutes: historyApiRoutes().filter(route => route.path.startsWith('/internal/history/v1/')),
  },
});

await createNodeServer(mastra, { tools: {}, studio: false, isDev: false });
