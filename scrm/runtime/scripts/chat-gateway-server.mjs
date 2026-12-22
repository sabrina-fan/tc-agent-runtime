// 票 7：聊天服务壳独立启动入口。
// 组装真实 Agent（loadAgentConfig / createConfiguredAgents 现有链路，agents.json 配置驱动）
// + chat-gateway handler，起 node:http 服务监听 GATEWAY_PORT（默认 8787）。
// 运行：node --import tsx scripts/chat-gateway-server.mjs
// 环境变量：GATEWAY_PORT、GATEWAY_AGENT_ID（默认取配置里第一个 Agent）、
//           GATEWAY_FOLLOWUP_ROUTE_ID（追问推荐的路由，默认第一条）、GATEWAY_TOKEN（可选鉴权）、
//           以及既有模型/工具链路所需的 ARK_API_KEY、CATALOG_MCP_URL 等。

import { createServer } from 'node:http';
import { configuredAgentIds, createConfiguredAgents, loadAgentConfig } from '../src/agent-config.js';
import { configuredRoutes, credentialFor } from '../src/config.js';
import { createFollowupGenerator } from '../src/followup-suggestions.js';
import { createChatGateway } from '../src/chat-gateway.js';

const specs = loadAgentConfig();
const ids = configuredAgentIds(specs);
if (ids.length === 0) {
  console.error('没有可用的配置型 Agent：请检查 agents.json / SCRM_AGENTS_CONFIG。');
  process.exit(1);
}

const agentId = process.env.GATEWAY_AGENT_ID?.trim();
if (agentId && !ids.includes(agentId)) {
  console.error(`GATEWAY_AGENT_ID=${agentId} 不在已配置列表里：${ids.join(', ')}`);
  process.exit(1);
}

const agents = createConfiguredAgents();
const agent = agents[agentId ?? ids[0]!];

// 追问推荐复用 followup-suggestions；凭据缺失只告警不阻断主回答链路。
let followup;
try {
  const routes = configuredRoutes();
  const routeId = process.env.GATEWAY_FOLLOWUP_ROUTE_ID?.trim();
  const route = routes.find(candidate => candidate.id === routeId) ?? routes[0];
  if (route) followup = createFollowupGenerator({ route, apiKey: credentialFor(route) });
  else console.warn('未配置任何模型路由，追问推荐降级为空 suggestions。');
} catch (error) {
  console.warn(`追问推荐初始化失败，降级为空 suggestions：${String((error as Error)?.message ?? error)}`);
}

const gateway = createChatGateway({
  agent,
  ...(followup ? { followup } : {}),
  ...(process.env.GATEWAY_TOKEN?.trim() ? { token: process.env.GATEWAY_TOKEN.trim() } : {}),
});

const port = Number(process.env.GATEWAY_PORT ?? 8787);
createServer((req, res) => { void gateway.requestHandler(req, res); }).listen(port, () => {
  console.log(`chat-gateway listening on http://127.0.0.1:${port}/agent/chat (agent=${agent.name ?? agentId ?? ids[0]})`);
});
