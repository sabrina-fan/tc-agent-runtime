import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { Agent } from '@mastra/core/agent';
import { loadPrompt } from './prompt.js';
import {
  AgentConfigError,
  configuredAgentIds,
  createConfiguredAgents,
  createConfiguredRouteModel,
  hasForeignPrice,
  loadAgentConfig,
  commerceBailianRoute,
  resolveConfiguredModel,
} from './agent-config.js';
import type { Route } from './config.js';

const promptsDir = resolve(import.meta.dirname, '..', 'prompts');

const withConfig = async (body: unknown, run: (path: string) => Promise<void> | void) => {
  const dir = await mkdtemp(join(tmpdir(), 'scrm-agent-config-'));
  try {
    const path = join(dir, 'agents.json');
    await writeFile(path, typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
    await run(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const valid = {
  agents: [
    {
      id: 'commerce-seller',
      name: '带货助手',
      description: '面向买家的带货助手',
      audience: 'customer',
      promptFile: 'commerce-seller.v0.1.md',
      maxSteps: 3,
      maxOutputTokens: 1200,
      tools: [],
    },
  ],
};

const expectCode = (fn: () => unknown, code: string) => {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof AgentConfigError, `期望 AgentConfigError，实际 ${String(error)}`);
    assert.equal(error.code, code, `实际错误码 ${error.code}：${error.message}`);
    return true;
  });
};

test('默认配置能声明带货 Agent，提示词取自 prompts 目录', async () => {
  await withCatalogEnv(false, async () => {
    const specs = loadAgentConfig();
    assert.deepEqual(configuredAgentIds(specs), ['commerce-seller', 'followup-suggester'], '追问建议器作为第二个轻量 Agent 挂载，前端「继续问」由它动态生成');
    const spec = specs[0]!;
    assert.equal(spec.id, 'commerce-seller');
    assert.equal(spec.name, '带货助手');
    assert.equal(spec.maxSteps, 16);
    assert.equal(spec.temperature, 0);
    assert.equal(spec.webSearch, false, '方舟联网插件与 function calling 互斥，带工具时改用 commerce-web-search 工具检索');
    assert.deepEqual(spec.tools, ['catalog-products', 'commerce-web-search'], '商品货盘 + 联网搜索工具经 preset 声明，由 CATALOG_MCP_URL / VOLCENGINE_SEARCH_API_KEY 决定是否真正挂载');
    // 票 5：默认配置已切换到 v0.5 两态提示词。
    assert.equal(spec.promptFile, 'commerce-seller.v0.5.md');
    assert.match(spec.instructions, /没有接入 OPC 工作台商品货盘/u, '未配置 CATALOG_MCP_URL 时 v0.5 走「未接入货盘」适配段');
    assert.match(spec.instructions, /宠物类目闸门/u);
  });
});

test('追问建议器是轻量配置：单步、无工具、小输出、可变温度', async () => {
  await withCatalogEnv(false, async () => {
    const specs = loadAgentConfig();
    const spec = specs.find(s => s.id === 'followup-suggester');
    assert.ok(spec, 'followup-suggester 必须在 agents.json 中声明');
    assert.equal(spec.maxSteps, 1, '单步生成，不做多轮检索');
    assert.deepEqual(spec.tools, [], '建议器不挂任何工具');
    assert.equal(spec.webSearch, false);
    assert.equal(spec.maxOutputTokens, undefined);
    assert.equal(specs.find(s => s.id === 'commerce-seller')!.maxOutputTokens, undefined);
    assert.equal(spec.temperature, 0.6, '建议需要多样性');
    assert.equal(spec.promptFile, 'followup-suggester.v0.1.md');
    assert.match(spec.instructions, /只输出 2 行/u, '提示词要求每行一条追问');
  });
});

test('配置文件缺失时返回空表，不影响其它 Agent 启动', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'scrm-agent-config-missing-'));
  try {
    assert.deepEqual(loadAgentConfig(join(dir, 'nope.json')), []);
    assert.deepEqual(Object.keys(createConfiguredAgents({ configPath: join(dir, 'nope.json') })), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('不能占用内置 Agent 的 id', async () => {
  await withConfig(
    { agents: [{ ...valid.agents[0], id: 'teacher-twin' }, ...valid.agents] },
    path => expectCode(
      () => createConfiguredAgents({ configPath: path, reservedIds: ['teacher-twin', 'teacher-assistant'] }),
      'AGENT_ID_RESERVED',
    ),
  );
});

test('配置内重复 id 直接拒绝', async () => {
  await withConfig({ agents: [valid.agents[0], valid.agents[0]] }, path => expectCode(
    () => createConfiguredAgents({ configPath: path }),
    'AGENT_ID_DUPLICATE',
  ));
});

test('引用未注册的工具 preset 会在启动时失败并指出名字', async () => {
  await withConfig(
    { agents: [{ ...valid.agents[0], tools: ['product-catalog'] }] },
    path => {
      assert.throws(
        () => createConfiguredAgents({ configPath: path }),
        (error: unknown) => {
          assert.ok(error instanceof AgentConfigError);
          assert.equal(error.code, 'AGENT_TOOL_UNKNOWN');
          assert.match(error.message, /product-catalog/u);
          return true;
        },
      );
    },
  );
});

test('id 与模型写法不合法时拒绝', async () => {
  await withConfig({ agents: [{ ...valid.agents[0], id: 'Commerce_Seller' }] }, path => expectCode(
    () => createConfiguredAgents({ configPath: path }),
    'AGENT_CONFIG_INVALID',
  ));
  await withConfig({ agents: [{ ...valid.agents[0], model: 'qwen3.8-max' }] }, path => expectCode(
    () => createConfiguredAgents({ configPath: path }),
    'AGENT_CONFIG_INVALID',
  ));
});

test('联网开关默认关闭，非布尔值或非方舟模型启用时拒绝', async () => {
  await withConfig(valid, path => assert.equal(loadAgentConfig(path)[0]!.webSearch, false));
  for (const patch of [{ webSearch: 'true' }, { webSearch: true }, { webSearch: true, model: 'scrm/company-bailian/qwen3.8-max' }]) {
    await withConfig({ agents: [{ ...valid.agents[0], ...patch }] }, path => expectCode(
      () => loadAgentConfig(path), 'AGENT_CONFIG_INVALID',
    ));
  }
});

test('模型可以指向方舟 provider，不再只能走 scrm 网关', async () => {
  await withConfig(
    { agents: [{ ...valid.agents[0], model: 'ark/doubao-seed-2-1-lite-260915' }] },
    path => {
      assert.equal(loadAgentConfig(path)[0]!.model, 'ark/doubao-seed-2-1-lite-260915');
    },
  );
});

test('方舟模型缺 ARK_API_KEY 时启动即失败，不静默回落到网关', async () => {
  await withConfig(
    { agents: [{ ...valid.agents[0], model: 'ark/doubao-seed-2-1-lite-260915' }] },
    path => {
      const saved = process.env.ARK_API_KEY;
      delete process.env.ARK_API_KEY;
      try {
        expectCode(() => createConfiguredAgents({ configPath: path }), 'ARK_CREDENTIAL_MISSING');
      } finally {
        if (saved !== undefined) process.env.ARK_API_KEY = saved;
      }
    },
  );
});

test('未知 provider 前缀与非法方舟地址都被拒绝', async () => {
  await withConfig({ agents: [{ ...valid.agents[0], model: 'openai/gpt-4o' }] }, path => expectCode(
    () => createConfiguredAgents({ configPath: path }),
    'AGENT_CONFIG_INVALID',
  ));
  const savedUrl = process.env.ARK_BASE_URL;
  const savedKey = process.env.ARK_API_KEY;
  process.env.ARK_API_KEY = 'test-key';
  try {
    for (const url of ['http://ark.cn-beijing.volces.com/api/plan/v3', 'https://evil.example.com/api/plan/v3']) {
      process.env.ARK_BASE_URL = url;
      await withConfig(
        { agents: [{ ...valid.agents[0], model: 'ark/doubao-seed-2-1-lite-260915' }] },
        path => expectCode(() => createConfiguredAgents({ configPath: path }), 'ARK_ENDPOINT_NOT_ALLOWED'),
      );
    }
  } finally {
    if (savedUrl === undefined) delete process.env.ARK_BASE_URL; else process.env.ARK_BASE_URL = savedUrl;
    if (savedKey === undefined) delete process.env.ARK_API_KEY; else process.env.ARK_API_KEY = savedKey;
  }
});

test('方舟模型解析成实例而不是继续交给网关', () => {
  const savedKey = process.env.ARK_API_KEY;
  process.env.ARK_API_KEY = 'test-key';
  try {
    const resolved = resolveConfiguredModel('ark/doubao-seed-2-1-lite-260915');
    assert.equal(typeof resolved, 'object');
    assert.equal((resolved as { modelId?: string }).modelId, 'doubao-seed-2-1-lite-260915');
    assert.equal((resolved as { specificationVersion?: string }).specificationVersion, 'v3');
    // scrm/ 前缀仍返回字符串，交给已注册网关，避免复制现有路由逻辑。
    assert.equal(typeof resolveConfiguredModel('scrm/company-bailian/qwen3.8-max'), 'string');
  } finally {
    if (savedKey === undefined) delete process.env.ARK_API_KEY; else process.env.ARK_API_KEY = savedKey;
  }
});

test('提示词文件不存在时报错并带上 Agent id', async () => {
  await withConfig({ agents: [{ ...valid.agents[0], promptFile: 'missing.v9.md' }] }, path => {
    assert.throws(
      () => createConfiguredAgents({ configPath: path }),
      (error: unknown) => {
        assert.ok(error instanceof AgentConfigError);
        assert.equal(error.code, 'AGENT_PROMPT_MISSING');
        assert.match(error.message, /commerce-seller/u);
        return true;
      },
    );
  });
});

test('JSON 写坏时报错并带上文件路径', async () => {
  await withConfig('{ agents: [] }', path => {
    assert.throws(
      () => loadAgentConfig(path),
      (error: unknown) => {
        assert.ok(error instanceof AgentConfigError);
        assert.equal(error.code, 'AGENT_CONFIG_UNREADABLE');
        assert.match(error.message, /agents\.json/u);
        return true;
      },
    );
  });
});

test('按配置构建出的 Agent 各自独立，id 与名称按配置生效', async () => {
  await withConfig(
    {
      agents: [
        valid.agents[0],
        { ...valid.agents[0], id: 'commerce-helper', name: '带货副手' },
      ],
    },
    path => {
      const agents = createConfiguredAgents({ configPath: path });
      assert.deepEqual(Object.keys(agents), ['commerce-seller', 'commerce-helper']);
      assert.equal(agents['commerce-seller']!.id, 'commerce-seller');
      assert.equal(agents['commerce-seller']!.name, '带货助手');
      assert.equal(agents['commerce-helper']!.name, '带货副手');
      // memory/tools 是 Mastra 的私有字段，外部读不到；隔离性由 createStudioMemory(id) 按 id 构造保证。
      assert.notStrictEqual(agents['commerce-seller'], agents['commerce-helper']);
    },
  );
});

test('默认配置里的提示词文件真实存在且非空', () => {
  const body = readFileSync(resolve(promptsDir, 'commerce-seller.v0.4.md'), 'utf8');
  assert.ok(body.trim().length > 200);
  assert.match(body, /Runtime 适配规则/u);
  assert.match(body, /明确说自己是 AI/u);
});

// ---- 票 3：商品 MCP 接入，提示词 v0.5 两态适配段 ----

const withCatalogEnv = async (enabled: boolean, run: () => Promise<void> | void) => {
  const saved = process.env.CATALOG_MCP_URL;
  if (enabled) process.env.CATALOG_MCP_URL = 'http://127.0.0.1:9/mcp';
  else delete process.env.CATALOG_MCP_URL;
  try {
    await run();
  } finally {
    if (saved === undefined) delete process.env.CATALOG_MCP_URL; else process.env.CATALOG_MCP_URL = saved;
  }
};

const v05Config = { agents: [{ ...valid.agents[0], promptFile: 'commerce-seller.v0.5.md' }] };

test('默认配置已切 v0.5，未配置 CATALOG_MCP_URL 时加载「未接入货盘」适配段', async () => {
  await withCatalogEnv(false, () => {
    const specs = loadAgentConfig();
    const spec = specs[0]!;
    // 票 5：agents.json 的 promptFile 已切到 v0.5，未接入货盘时行为仍是「未接入」变体。
    assert.equal(spec.promptFile, 'commerce-seller.v0.5.md');
    assert.match(spec.instructions, /没有接入 OPC 工作台商品货盘/u);
    assert.doesNotMatch(spec.instructions, /已接入站内商品货盘/u);
    assert.doesNotMatch(spec.instructions, /\[商品:/u, '未接入货盘时不应出现商品 ID 记号说明');
    assert.match(spec.instructions, /宠物类目闸门/u);
  });
});

test('配置 v0.5 且未配置 CATALOG_MCP_URL 时加载「未接入货盘」适配段', async () => {
  await withCatalogEnv(false, async () => {
    await withConfig(v05Config, path => {
      const spec = loadAgentConfig(path)[0]!;
      assert.match(spec.instructions, /没有接入 OPC 工作台商品货盘/u);
      assert.doesNotMatch(spec.instructions, /已接入站内商品货盘/u);
      assert.doesNotMatch(spec.instructions, /\[商品:/u, '未接入货盘时不应出现商品 ID 记号说明');
      // 0.x 闸门在未接入变体里同样完整存在
      assert.match(spec.instructions, /宠物类目闸门/u);
      assert.match(spec.instructions, /广告合规闸门/u);
      assert.match(spec.instructions, /真实性闸门/u);
    });
  });
});

test('配置 v0.5 且已配置 CATALOG_MCP_URL 时加载「已接入货盘」适配段', async () => {
  await withCatalogEnv(true, async () => {
    await withConfig(v05Config, path => {
      const spec = loadAgentConfig(path)[0]!;
      assert.match(spec.instructions, /已接入站内商品货盘/u);
      assert.match(spec.instructions, /search_products/u);
      assert.match(spec.instructions, /get_product/u);
      assert.match(spec.instructions, /list_sections/u);
      assert.match(spec.instructions, /\[商品:<id>\]/u, '必须写明商品 ID 固定记号格式');
      assert.match(spec.instructions, /暂时查不了商品/u);
      assert.match(spec.instructions, /工具调用总上限 4 次/u, '一轮回答的硬性工具上限（替代旧的软性自限）');
      assert.match(spec.instructions, /第 4 次调用结束后必须直接写出回答/u, '硬性停止动作，防止检索跑满 maxSteps 空回答');
      assert.match(spec.instructions, /不用于选品/u, '联网搜索不用于选品，只用于平台规则核实');
      assert.doesNotMatch(spec.instructions, /没有接入 OPC 工作台商品货盘/u);
      // 0.x 闸门在已接入变体里同样完整存在
      assert.match(spec.instructions, /宠物类目闸门/u);
      assert.match(spec.instructions, /广告合规闸门/u);
      assert.match(spec.instructions, /真实性闸门/u);
    });
  });
});

test('v0.5 正文保持 v0.4 原样，未接入变体一字不改保留 v0.4 适配段', () => {
  const v04 = readFileSync(resolve(promptsDir, 'commerce-seller.v0.4.md'), 'utf8').trim();
  const v05 = readFileSync(resolve(promptsDir, 'commerce-seller.v0.5.md'), 'utf8');
  const adaptIndex = v04.indexOf('## Runtime 适配规则');
  const base = v04.slice(0, adaptIndex);
  const adaptBullets = v04.slice(v04.indexOf('\n', adaptIndex) + 1);
  assert.ok(v05.startsWith(base), 'v0.5 正文必须与 v0.4 适配段之前的内容完全一致');
  assert.ok(v05.includes(adaptBullets), '未接入货盘变体必须一字不改保留 v0.4 适配段');
});

// ---- 票 4：输出闸门扩展（价格佣金禁出 + 商品 ID 记号校验） ----

async function withMockModel(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  return {
    server,
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

const chatCompletion = (text: string, index: number) => JSON.stringify({
  id: `catalog-gate-${index}`, object: 'chat.completion', created: 1, model: 'synthetic-model',
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: text } }],
});

const catalogRoute = (baseURL: string): Route => ({
  id: 'catalog-gate-test', source: 'ark', account: 'company', model: 'synthetic-model',
  baseURL: `${baseURL}/v1`, credential: 'ARK_API_KEY', thinkingFormat: 'deepseek', imageInput: false,
});

test('已配置 CATALOG_MCP_URL：回答带价格时触发重生成，重生成后干净则通过且记录 rawOutputRetries=1', async () => {
  await withCatalogEnv(true, async () => {
    const requests: Record<string, unknown>[] = [];
    const model = await withMockModel(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(chatCompletion(requests.length === 1 ? '这款宠物粮只要 29.9 元，闭眼入。' : '今天带 [商品:p123]，它专门粘衣服上的浮毛。', requests.length));
    });
    try {
      const agent = new Agent({ id: 'catalog-price-retry', name: '价格重试合成', instructions: '回答选品问题。',
        maxRetries: 0, model: createConfiguredRouteModel(catalogRoute(model.url), 'synthetic-key', { webSearch: true }) });
      const result = await agent.generate('今天带什么？', { maxSteps: 1 });
      assert.doesNotMatch(result.text, /29\.9/u, '价格数字不得透传给学员');
      assert.match(result.text, /\[商品:p123\]/u);
      assert.equal(requests.length, 2, '首次命中价格必须自动重生成一次');
      const metadata = await result.providerMetadata;
      assert.equal(metadata?.ark?.rawOutputRetries, 1);
    } finally { await model.close(); }
  });
});

test('已配置 CATALOG_MCP_URL：合法 [商品:<id>] 记号原样通过，不重试', async () => {
  await withCatalogEnv(true, async () => {
    const requests: Record<string, unknown>[] = [];
    const model = await withMockModel(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(chatCompletion('今天带 [商品:p123]，一句话理由：它专门解决长毛猫打结浮毛。', requests.length));
    });
    try {
      const agent = new Agent({ id: 'catalog-marker-valid', name: '记号合法合成', instructions: '回答选品问题。',
        maxRetries: 0, model: createConfiguredRouteModel(catalogRoute(model.url), 'synthetic-key', { webSearch: true }) });
      const result = await agent.generate('今天带什么？', { maxSteps: 1 });
      assert.match(result.text, /\[商品:p123\]/u);
      assert.equal(requests.length, 1, '合法记号不应触发重试');
    } finally { await model.close(); }
  });
});

test('已配置 CATALOG_MCP_URL：残缺 [商品:] 记号触发重生成，重生成仍命中则走兜底话术', async () => {
  await withCatalogEnv(true, async () => {
    const requests: Record<string, unknown>[] = [];
    const model = await withMockModel(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(chatCompletion('今天带 [商品:]，理由是它好用。', requests.length));
    });
    try {
      const agent = new Agent({ id: 'catalog-marker-fallback', name: '残缺记号合成', instructions: '回答选品问题。',
        maxRetries: 0, model: createConfiguredRouteModel(catalogRoute(model.url), 'synthetic-key', { webSearch: true }) });
      const result = await agent.generate('今天带什么？', { maxSteps: 1 });
      assert.doesNotMatch(result.text, /\[商品:/u, '残缺记号不得透传给学员');
      assert.equal(requests.length, 2, '兜底前最多重试一次');
      const metadata = await result.providerMetadata;
      assert.equal(metadata?.ark?.rawOutputRetries, 1);
    } finally { await model.close(); }
  });
});

test('未配置 CATALOG_MCP_URL 时价格数字不触发检测，行为与现在一致', async () => {
  await withCatalogEnv(false, async () => {
    const requests: Record<string, unknown>[] = [];
    const model = await withMockModel(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(chatCompletion('这款宠物粮只要 29.9 元。', requests.length));
    });
    try {
      const agent = new Agent({ id: 'catalog-gate-off', name: '无货盘合成', instructions: '回答选品问题。',
        maxRetries: 0, model: createConfiguredRouteModel(catalogRoute(model.url), 'synthetic-key', { webSearch: true }) });
      const result = await agent.generate('这款多少钱？', { maxSteps: 1 });
      assert.match(result.text, /29\.9 元/u);
      assert.equal(requests.length, 1, '未接入货盘时不做价格质检，不重试');
    } finally { await model.close(); }
  });
});

// ---- 票 5 修复 1：价格闸门学员预算数字白名单 ----

test('hasForeignPrice：学员说过的价格数字复述不命中，外来价格命中', () => {
  assert.equal(
    hasForeignPrice('50 元以内可以带 [商品:p009] 宠物玩具球，耐咬好玩。', '50 元以内推荐个狗玩具'),
    false, '复述学员说的 50 元不算价格泄漏',
  );
  assert.equal(
    hasForeignPrice('这款狗狗漏食球只要 29.9 元。', '推荐个狗玩具'),
    true, '学员没说过的价格必须命中',
  );
  assert.equal(
    hasForeignPrice('预算一百块的话，这款日常 100 块以内能拿下。', '预算一百块帮我挑个狗玩具'),
    false, '中文数字预算要和阿拉伯数字价格等价放行',
  );
  assert.equal(
    hasForeignPrice('这款日常 100 块以内能拿下。', '预算两百块帮我挑个狗玩具'),
    true, '学员说的数字对不上仍然命中',
  );
  assert.equal(
    hasForeignPrice('一款 50 元左右，另一款 29.9 元。', '50 元左右的狗玩具'),
    true, '学员说过的放行，没说过的命中',
  );
  assert.equal(
    hasForeignPrice('这款 45.90 元。', '50 元以内推荐个狗玩具'),
    true, '两位小数金额照常命中',
  );
  assert.equal(hasForeignPrice('回答里没有任何价格信息。', ''), false, '干净回答不命中');
});

test('学员预算复述（50 元以内）不触发价格重生成', async () => {
  await withCatalogEnv(true, async () => {
    const requests: Record<string, unknown>[] = [];
    const model = await withMockModel(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(chatCompletion('50 元以内可以带 [商品:p009] 宠物玩具球，耐咬弹力好，玩具类目里很好带。', requests.length));
    });
    try {
      const agent = new Agent({ id: 'catalog-price-budget-50', name: '预算复述合成', instructions: '回答选品问题。',
        maxRetries: 0, model: createConfiguredRouteModel(catalogRoute(model.url), 'synthetic-key', { webSearch: true }) });
      const result = await agent.generate('50 元以内推荐个狗玩具', { maxSteps: 1 });
      assert.match(result.text, /50 元/u, '学员说过的预算数字应原样保留');
      assert.equal(requests.length, 1, '复述学员预算数字不应触发重试');
    } finally { await model.close(); }
  });
});

test('学员中文预算（预算一百块）与阿拉伯数字价格等价，不触发价格重生成', async () => {
  await withCatalogEnv(true, async () => {
    const requests: Record<string, unknown>[] = [];
    const model = await withMockModel(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      requests.push(JSON.parse(Buffer.concat(chunks).toString()));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(chatCompletion('预算一百块的话可以带 [商品:p012] 漏食球，狗狗益智玩具，日常 100 块以内就能拿下。', requests.length));
    });
    try {
      const agent = new Agent({ id: 'catalog-price-budget-100', name: '中文预算合成', instructions: '回答选品问题。',
        maxRetries: 0, model: createConfiguredRouteModel(catalogRoute(model.url), 'synthetic-key', { webSearch: true }) });
      const result = await agent.generate('预算一百块帮我挑个狗玩具', { maxSteps: 1 });
      assert.match(result.text, /100 块/u);
      assert.equal(requests.length, 1, '中文预算一百块 = 100 块，不应触发重试');
    } finally { await model.close(); }
  });
});

test('小它使用专用百炼路由，追问建议器关闭思考，拒绝将密钥发到其他域名', () => {
  const saved = process.env;
  try {
    process.env = { ...saved, COMMERCE_MODEL: 'bailian/deepseek-v4.1-flash',
      COMMERCE_BAILIAN_BASE_URL: 'https://example.invalid/v1', COMMERCE_REASONING_EFFORT: 'low',
      COMMERCE_BAILIAN_API_KEY: 'synthetic-key' };
    const [seller, followup] = loadAgentConfig();
    assert.equal(seller!.model, 'bailian/deepseek-v4.1-flash');
    assert.equal(followup!.model, 'bailian/deepseek-v4.1-flash');
    assert.equal(followup!.thinking, false, '追问建议器与带货助手靠思考开关区分');
    assert.throws(() => resolveConfiguredModel(seller!.model), /MODEL_ENDPOINT_NOT_ALLOWED/u);
    process.env.COMMERCE_BAILIAN_BASE_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
    delete process.env.COMMERCE_BAILIAN_API_KEY;
    assert.throws(() => resolveConfiguredModel(seller!.model), /MODEL_CREDENTIAL_MISSING/u);
  } finally { process.env = saved; }
});

test('百炼低思考请求同时启用思考并指定 low', async () => {
  const requests: Record<string, unknown>[] = [];
  const server = await withMockModel(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(chatCompletion('收到', 1));
  });
  try {
    const route: Route = { ...catalogRoute(server.url), source: 'bailian', thinkingFormat: 'bailian' };
    const model = createConfiguredRouteModel(route, 'synthetic-key', { reasoningEffort: 'low' });
    await model.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }] });
    assert.equal(requests[0]?.enable_thinking, true);
    assert.equal(requests[0]?.reasoning_effort, 'low');
    assert.equal(requests[0]?.thinking, undefined);
  } finally { await server.close(); }
});

// ---- 2026-12-14：带货助手开启读图、追问建议器换不思考的 deepseek ----

test('带货助手百炼路由已开启图片输入，图片随请求透传给模型', async () => {
  const saved = process.env;
  const requests: Record<string, unknown>[] = [];
  const server = await withMockModel(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(chatCompletion('看到了一个红色方块。', 1));
  });
  try {
    process.env = { ...saved, COMMERCE_BAILIAN_BASE_URL: 'https://scrm-test.cn-beijing.maas.aliyuncs.com/v1',
      COMMERCE_BAILIAN_API_KEY: 'synthetic-key' };
    assert.equal(commerceBailianRoute().imageInput, true, '带货路由必须开启读图');
    // 路由已开启读图：同一形状的本地路由带图片时必须真正发出去，不再被本地拦下。
    const route: Route = { ...commerceBailianRoute(), baseURL: `${server.url}/v1` };
    const model = createConfiguredRouteModel(route, 'synthetic-key');
    await model.doGenerate({
      prompt: [{ role: 'user', content: [
        { type: 'text', text: '这张图是什么？' },
        { type: 'file', mediaType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' },
      ] }],
    });
    assert.equal(requests.length, 1, '图片请求必须真正发出去，不能被本地拦下');
    assert.match(JSON.stringify(requests[0]?.messages), /image_url|data:image\/png/u, '请求体里应带图片');
  } finally { process.env = saved; await server.close(); }
});

test('追问建议器走百炼 deepseek 且关闭思考', () => {
  const saved = process.env;
  try {
    process.env = { ...saved, COMMERCE_BAILIAN_BASE_URL: 'https://scrm-test.cn-beijing.maas.aliyuncs.com/v1',
      COMMERCE_BAILIAN_API_KEY: 'synthetic-key' };
    delete process.env.COMMERCE_REASONING_EFFORT;
    const [, followup] = loadAgentConfig();
    assert.equal(followup!.model, 'bailian/deepseek-v4.1-flash', '追问建议器应改用百炼 deepseek');
    assert.equal(followup!.thinking, false, '追问建议器应关闭思考');
    // 关闭思考的路由不得依赖 COMMERCE_REASONING_EFFORT，也不应下发 reasoning_effort。
    const quiet = resolveConfiguredModel(followup!.model, { thinking: followup!.thinking });
    assert.notEqual(typeof quiet, 'string', '应解析成可调用模型');
    // 开启思考的路由仍要求该变量，证明两条分支确实不同。
    assert.throws(() => resolveConfiguredModel(followup!.model, { thinking: true }));
  } finally { process.env = saved; }
});
