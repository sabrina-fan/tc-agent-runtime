// 商品 MCP mock server：按小它真实服务契约（feature/sunwentong@96f9488）逐条对齐。
// 真实契约要点（票 6 源码核实）：
//   1. POST /mcp/assistant，Streamable HTTP 无状态；不强制 initialize 握手（SDK 1.32.2 源码确认）。
//   2. Accept 必须同时含 application/json 与 text/event-stream，否则 406。
//   3. 响应是 text/event-stream SSE 流（enableJsonResponse 未开启）：`event: message\ndata: {...}\n\n`。
//   4. 工具成功：result.content[0].text = JSON.stringify(数据)，另有 structuredContent 同值。
//      search_products → { items, limit }；get_product → 商品对象；list_sections → { sections }。
//   5. 工具失败：HTTP 200 + result.isError=true，text = {error:{code:数字,type,message,retryable}}。
//      41004 product_not_found / 41001 product_offline / 42901 限流 / 50401 timeout / 50000 internal。
//   6. 鉴权失败：HTTP 401 + JSON-RPC error {code:-32001,message:'invalid_token'}。
//   7. tools/call 必须带 x-request-id / x-session-id，匹配 ^[A-Za-z0-9_-]{1,128}$，否则 400。
//   8. 限流：同一 requestId 最多 6 次工具调用；同一 sessionId 每秒最多 2 次。
//   9. 商品字段：id 为数字；salePriceCents/salePriceYuan 双份价格；coverImageUrl；
//      sections 内嵌 [{id,name}]。
// 启动：node scripts/mock-catalog-mcp.mjs（环境变量 MOCK_TOKEN，默认 'dev-token'）
import { createServer } from 'node:http';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';

const MCP_PATH = '/mcp/assistant';
const RATE_LIMIT_PER_REQUEST_ID = 6;
const SESSION_RATE_PER_SECOND = 2;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 20;

// ---------- 内联假商品数据（宠物类目，30 条，4 个分区，id 为数字） ----------

// [id, name, description]
const sections = [
  [1, '猫砂与清洁', '猫砂、除臭、清洁用品'],
  [2, '玩具与互动', '玩具球、逗猫棒等互动玩具'],
  [3, '零食与冻干', '冻干零食与营养品'],
  [4, '出行与智能用品', '牵引、喂食器、饮水机等'],
];

// [id, sectionId, title, subtitle, cover, priceFen, originalPriceFen, commissionRate(万分比), sales30d, sellingPoints]
const rawProducts = [
  [1, 1, '豆腐猫砂 除臭结团 6L', '奶香豆腐渣原料，快速吸水结团', 'https://img.example.com/1.jpg', 1990, 2990, 1200, 8642, ['遇水速溶可冲厕所', '低粉尘不呛鼻']],
  [2, 1, '混合猫砂 膨润土豆腐 20kg', '膨润土+豆腐双效混合', 'https://img.example.com/2.jpg', 4590, 5990, 900, 12034, ['结团更牢固', '大包装更划算']],
  [3, 1, '矿石猫砂 强效除臭 12L', '天然矿石微孔吸附异味', 'https://img.example.com/3.jpg', 3990, 4990, 1000, 5210, ['除臭力强', '几乎零粉尘']],
  [4, 1, '猫咪消毒喷雾 500ml', '宠物友好配方，食盆笼舍通用', 'https://img.example.com/4.jpg', 1590, 2290, 1500, 3320, ['无酒精不刺激', '一喷即净免冲洗']],
  [5, 1, '自动猫砂盆过滤垫', '落砂收集，减少带砂出盆', 'https://img.example.com/5.jpg', 1290, 1990, 1800, 2100, ['EVA材质防滑', '可裁剪适配大部分砂盆']],
  [6, 1, '玉米猫砂 6L×2 组合', '天然玉米淀粉制成', 'https://img.example.com/6.jpg', 3590, 4590, 1100, 4560, ['植物原料更安心', '直接冲马桶']],
  [7, 1, '宠物除臭珠 450g', '倒进猫砂一搅，异味变香氛', 'https://img.example.com/7.jpg', 990, 1590, 2000, 6780, ['留香7天', '不粘爪不误食']],
  [8, 1, '猫砂铲 大孔新版', '大孔漏砂快，一体成型', 'https://img.example.com/8.jpg', 590, 990, 2200, 9100, ['一体成型不断裂', '大孔漏砂不粘底']],

  [9, 2, '宠物玩具球 耐咬弹力球 3 只装', '高弹TPR材质，磨牙互动', 'https://img.example.com/9.jpg', 1290, 1990, 1600, 11200, ['高弹耐咬', '三只装轮换玩']],
  [10, 2, '逗猫棒 替换头套装', '羽毛+铃铛替换头共10个', 'https://img.example.com/10.jpg', 1690, 2590, 1500, 7340, ['10个替换头', '碳素杆不易断']],
  [11, 2, '猫抓板 瓦楞纸大号', '带猫薄荷，沙发救星', 'https://img.example.com/11.jpg', 1190, 1890, 1700, 8900, ['送猫薄荷', '双面可用']],
  [12, 2, '漏食球 狗狗益智玩具', '滚动漏粮，边玩边吃', 'https://img.example.com/12.jpg', 2290, 3290, 1300, 4120, ['调节漏食口', '可拆洗']],
  [13, 2, '激光逗猫笔', '一键开关，远近可调', 'https://img.example.com/13.jpg', 990, 1590, 2000, 6650, ['USB充电', '五档图案']],
  [14, 2, '猫隧道 折叠三通', '折叠收纳，可塞玩具', 'https://img.example.com/14.jpg', 3490, 4990, 1000, 2890, ['三通设计', '可折叠收纳']],
  [15, 2, '宠物飞盘 软胶款', '软胶不伤牙，浮水可捡', 'https://img.example.com/15.jpg', 1490, 2190, 1400, 3980, ['浮水材质', '软胶护齿']],

  [16, 3, '鸡肉冻干 60g', '单一原料，冻干锁鲜', 'https://img.example.com/16.jpg', 2590, 3590, 1300, 10240, ['单一肉源', '无添加诱食剂']],
  [17, 3, '三文鱼冻干 50g', '深海三文鱼，富含Omega-3', 'https://img.example.com/17.jpg', 2990, 3990, 1200, 7830, ['美毛护肤', '高蛋白']],
  [18, 3, '冻干鹌鹑 8只装', '整只冻干，磨牙洁齿', 'https://img.example.com/18.jpg', 1990, 2890, 1500, 5620, ['整只带骨', '磨牙洁齿']],
  [19, 3, '猫条 金枪鱼口味 20支', '一撕即喂，互动零食', 'https://img.example.com/19.jpg', 2290, 3290, 1100, 15300, ['20支大包装', '补水神器']],
  [20, 3, '狗狗洁齿骨 280g', '磨牙除口臭，分尺寸可选', 'https://img.example.com/20.jpg', 1890, 2690, 1300, 6240, ['除口臭', '多尺寸可选']],
  [21, 3, '羊奶粉 300g 罐装', '幼猫幼犬通用，低乳糖', 'https://img.example.com/21.jpg', 4590, 5990, 900, 5480, ['低乳糖不易腹泻', '罐装防潮']],
  [22, 3, '化毛膏 120g', '温和排毛球，猫用', 'https://img.example.com/22.jpg', 2590, 3290, 1200, 4760, ['温和配方', '换毛季必备']],
  [23, 3, '冻干混合桶 500g', '鸡肉蛋黄多春鱼混合', 'https://img.example.com/23.jpg', 4990, 6990, 1000, 8210, ['大桶混合装', '密封防潮盖']],

  [24, 4, '猫咪牵引绳 胸背一体', '防爆冲，反光条夜行安全', 'https://img.example.com/24.jpg', 2990, 3990, 1200, 6870, ['防爆冲卡扣', '反光条夜行安全']],
  [25, 4, '狗狗胸背带 反光款', '四点可调，不勒腋下', 'https://img.example.com/25.jpg', 3990, 5590, 1000, 5240, ['四点可调', '不勒腋下']],
  [26, 4, '自动喂食器 4L', '定时定量，App远程加餐', 'https://img.example.com/26.jpg', 19900, 29900, 600, 2130, ['App远程投喂', '干燥仓锁鲜']],
  [27, 4, '宠物饮水机 2.5L 无线款', '无线循环过滤，活水引导喝水', 'https://img.example.com/27.jpg', 12900, 16900, 700, 3960, ['无线不插电', '静音水泵']],
  [28, 4, '伊丽莎白圈 软边项圈', '软边不磕碰，进食不影响', 'https://img.example.com/28.jpg', 1590, 2390, 1600, 9450, ['软边不压脖子', '五档可调']],
  [29, 4, '宠物外出包 太空舱', '透气大视窗，航空箱标准', 'https://img.example.com/29.jpg', 8900, 12900, 800, 3050, ['透气网面', '可背可提']],
  [30, 4, '慢食碗 健康控速', '迷宫格设计，防狼吞虎咽', 'https://img.example.com/30.jpg', 1290, 1990, 1700, 7120, ['防噎控速', '防滑底座']],
];

function fenToYuan(fen) {
  return Math.round(fen) / 100;
}

// 真实契约的商品形状：publicProductSummary（catalog.service.ts）
const products = rawProducts.map(([id, sectionId, title, subtitle, coverImageUrl, priceFen, originalPriceFen, commissionRate, sales30d, sellingPoints]) => {
  const section = sections.find(item => item[0] === sectionId) ?? sections[0];
  const estimatedCommissionFen = Math.round(priceFen * commissionRate / 10000);
  return {
    id, title, subtitle, coverImageUrl,
    salePriceCents: priceFen, salePriceYuan: fenToYuan(priceFen),
    originalPriceCents: originalPriceFen, originalPriceYuan: fenToYuan(originalPriceFen),
    commissionRate, // 万分比，例如 1200 = 12%
    estimatedCommissionCents: estimatedCommissionFen, estimatedCommissionYuan: fenToYuan(estimatedCommissionFen),
    sales30d, sellingPoints,
    sections: [{ id: section[0], name: section[1] }],
  };
});

const sectionSummaries = sections.map(([id, name, description]) => ({
  id, name, description,
  productCount: products.filter(product => product.sections.some(item => item.id === id)).length,
}));

// ---------- 工具定义（与 mcp-server.factory.ts 一致） ----------

const tools = [
  {
    name: 'search_products',
    title: '搜索公开商品',
    description: '按关键词和分区查询站内上架公开商品。query 覆盖标题、副标题、卖点、分区名；limit 默认 10，最大 20。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词' },
        maxPriceCents: { type: 'integer', minimum: 0 },
        includeIds: { type: 'array', items: { type: 'integer' } },
        fullCatalog: { type: 'boolean' }, excludeIds: { type: 'array', items: { type: 'integer' } },
        salesOrder: { type: 'string', enum: ['asc', 'desc', 'random'] },
        minSales30d: { type: 'integer', minimum: 0 },
        maxSales30d: { type: 'integer', minimum: 0 },
        sectionId: { type: 'integer', description: '可选，分区 id，来自 list_sections' },
        limit: { type: 'integer', description: '返回条数，默认 10，最大 20' },
      },
    },
  },
  {
    name: 'get_product',
    title: '获取公开商品详情',
    description: '按商品 id 返回单个上架公开商品。不存在返回 product_not_found，已下架返回 product_offline。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'integer', description: '商品 id，正整数' } },
    },
  },
  {
    name: 'list_sections',
    title: '列出启用分区',
    description: '返回启用分区的 id、名称、描述和上架商品数。',
    inputSchema: { type: 'object', properties: {} },
  },
];

// ---------- 工具实现 ----------

// 搜索匹配用分词符：空格与常见连接符号
const QUERY_SPLIT_PATTERN = /[\s，、,+/×·()（）]+/u;

// 把 query 拆成匹配片段：整词 + 长度≥2 的滑窗子串 + 单个汉字（单字仅限汉字，避免数字噪声）。
function queryFragments(query) {
  const fragments = new Set();
  for (const token of query.trim().split(QUERY_SPLIT_PATTERN)) {
    if (!token) continue;
    fragments.add(token);
    for (let i = 0; i < token.length; i++) {
      for (let len = 2; i + len <= token.length; len++) fragments.add(token.slice(i, i + len));
      if (/[\u4e00-\u9fff]/u.test(token[i])) fragments.add(token[i]);
    }
  }
  return [...fragments];
}

function matchQuery(product, query) {
  if (!query || !query.trim()) return true;
  const haystack = [
    product.title, product.subtitle,
    ...product.sections.map(section => section.name),
    ...product.sellingPoints,
  ].join('\n');
  const fragments = queryFragments(query);
  if (!fragments.length) return true;
  return fragments.some(fragment => haystack.includes(fragment));
}

// 与真实服务一致的工具错误 detail（mcp-tools.service.ts）
const toolError = (code, type, message, retryable) => ({ code, type, message, retryable: Boolean(retryable) });

function executeTool(name, args, { offlineProductIds, items = products }) {
  switch (name) {
    case 'search_products': {
      const limitRaw = Number(args?.limit ?? DEFAULT_LIMIT);
      const limit = Number.isFinite(limitRaw)
        ? Math.min(MAX_LIMIT, Math.max(1, Math.trunc(limitRaw)))
        : DEFAULT_LIMIT;
      const ranges = [
        ['salePriceCents', args.minPriceCents, args.maxPriceCents],
        ['estimatedCommissionCents', args.minCommissionCents, args.maxCommissionCents],
        ['commissionRate', args.minCommissionRate, args.maxCommissionRate],
      ];
      const field = { price: 'salePriceCents', rate: 'commissionRate', commission: 'estimatedCommissionCents' }[args.sortBy?.replace(/Asc$|Desc$/, '')];
      const filtered = items.filter(product => (!args.includeIds || args.includeIds.includes(product.id)) && !args.excludeIds?.includes(product.id) &&
        matchQuery(product, String(args?.query ?? ''))
        && ranges.every(([key, min, max]) => (field !== key && min === undefined && max === undefined)
          || (product[key] != null && (min === undefined || product[key] >= min) && (max === undefined || product[key] <= max)))
        && (args.minSales30d === undefined || product.sales30d >= args.minSales30d)
        && (args.maxSales30d === undefined || product.sales30d <= args.maxSales30d)
        && (!Number.isInteger(args?.sectionId) || product.sections.some(section => section.id === args.sectionId)));
      if (args.salesOrder === 'asc' || args.salesOrder === 'desc') {
        filtered.sort((a, b) => (args.salesOrder === 'asc' ? 1 : -1) * (a.sales30d - b.sales30d));
      }
      if (field) filtered.sort((a, b) => (args.sortBy.endsWith('Asc') ? 1 : -1) * (a[field] - b[field] || a.id - b.id));
      const offset = args.offset ?? 0;
      return { items: filtered.slice(offset, offset + limit), sortBy: args.sortBy, limit, offset, total: filtered.length, hasMore: offset + limit < filtered.length };
    }
    case 'get_product': {
      const id = args?.id;
      if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) {
        throw toolError(41005, 'invalid_argument', 'id 必须为正整数', false);
      }
      if (offlineProductIds.has(id)) throw toolError(41001, 'product_offline', '商品已下架', false);
      const hit = items.find(product => product.id === id);
      if (!hit) throw toolError(41004, 'product_not_found', '商品不存在', false);
      // 详情额外带轮播/详情图（真实契约 publicDetailForAssistant）
      return { carousel: [], detailImages: [], ...hit };
    }
    case 'list_sections': {
      return { sections: sectionSummaries };
    }
    default:
      throw toolError(50000, 'internal_error', `未知工具：${name}`, true);
  }
}

// ---------- JSON-RPC / SSE 包络（与真实服务一致） ----------

const CONTEXT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

// 成功：HTTP 200 + SSE，result 含 content 与 structuredContent（mcp-tools.service.ts success()）
function successResult(id, data) {
  return {
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text: JSON.stringify(data) }],
      structuredContent: data,
    },
  };
}

// 工具失败：HTTP 200 + SSE，isError=true，数字错误码（mcp-tools.service.ts failure()）
function failureResult(id, detail) {
  const payload = { error: detail };
  return {
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload,
      isError: true,
    },
  };
}

// HTTP 层 JSON-RPC 错误（mcp.controller.ts sendJsonRpcError）
function httpRpcError(res, status, code, message) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }));
}

// 成功/工具失败统一走 SSE 响应（真实服务 enableJsonResponse 未开启）
function sseResponse(res, body) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end(`event: message\ndata: ${JSON.stringify(body)}\n\n`);
}

// ---------- HTTP 服务 ----------

export async function createMockCatalogMcpServer(options = {}) {
  const token = options.token ?? process.env.MOCK_TOKEN ?? 'dev-token';
  // 测试注入口：这些商品 id 一律按「已下架」处理（真实服务返回 41001 product_offline）
  const offlineProductIds = new Set(options.offlineProductIds ?? []);
  // 会话限流（真实契约 2 次/秒）；测试里传 0 禁用，另有专项测试按默认开启验证
  const requestLimit = options.maxCallsPerRequest ?? RATE_LIMIT_PER_REQUEST_ID;
  const sessionLimitPerSecond = Number(options.sessionRatePerSecond ?? SESSION_RATE_PER_SECOND);
  const rateCounters = new Map(); // requestId → 调用次数（上限 6）
  const sessionCalls = new Map(); // sessionId → 最近调用时间戳数组（每秒 2 次）
  const state = {
    lastHeaders: undefined,
    lastMethod: undefined,
    lastParams: undefined,
    lastStatus: 0,
    timeoutAborted: false,
  };

  const server = createServer(async (req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(Buffer.from(chunk)));
    req.on('end', async () => {
      state.lastHeaders = Object.fromEntries(Object.entries(req.headers).map(([key, value]) => [key, String(value)]));
      state.lastStatus = 0;
      state.lastMethod = undefined;
      state.lastParams = undefined;

      // 客户端超时主动断开时（连接未正常完成就关闭）记录下来，供测试观测
      res.on('close', () => {
        if (!res.writableEnded) state.timeoutAborted = true;
      });

      if (req.method !== 'POST' || new URL(req.url ?? '/', 'http://localhost').pathname !== MCP_PATH) {
        state.lastStatus = 404;
        return httpRpcError(res, 404, -32000, 'not_found');
      }

      // 契约 2：Accept 必须同时含两种类型（webStandardStreamableHttp.js 校验）
      const accept = String(req.headers.accept ?? '');
      if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
        state.lastStatus = 406;
        return httpRpcError(res, 406, -32000, 'Not Acceptable: Client must accept text/event-stream');
      }

      // 契约 6：Bearer 鉴权
      const authorization = req.headers.authorization ?? '';
      if (!/^Bearer\s+(.+)$/i.test(authorization) || authorization.replace(/^Bearer\s+/i, '').trim() !== token) {
        state.lastStatus = 401;
        return httpRpcError(res, 401, -32001, 'invalid_token');
      }

      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        state.lastStatus = 400;
        return httpRpcError(res, 400, -32700, 'parse_error');
      }
      const method = body.method;
      const params = (body.params ?? {});
      state.lastMethod = typeof method === 'string' ? method : undefined;
      state.lastParams = params;

      if (method === 'tools/list') {
        state.lastStatus = 200;
        return sseResponse(res, { jsonrpc: '2.0', id: body.id, result: { tools } });
      }

      if (method !== 'tools/call') {
        state.lastStatus = 400;
        return httpRpcError(res, 400, -32601, `method_not_found: ${String(method)}`);
      }

      // 契约 7：tools/call 必须带合规的 x-request-id / x-session-id
      const requestId = String(req.headers['x-request-id'] ?? '');
      const sessionId = String(req.headers['x-session-id'] ?? '');
      if (!CONTEXT_ID_PATTERN.test(requestId)) {
        state.lastStatus = 400;
        return httpRpcError(res, 400, -32602, 'missing_or_invalid_request_id');
      }
      if (!CONTEXT_ID_PATTERN.test(sessionId)) {
        state.lastStatus = 400;
        return httpRpcError(res, 400, -32602, 'missing_or_invalid_session_id');
      }

      // 契约 8：限流——同一 requestId 上限 6 次（HTTP 200 + isError）
      const used = rateCounters.get(requestId) ?? 0;
      if (requestLimit > 0 && used >= requestLimit) {
        state.lastStatus = 200;
        return sseResponse(res, failureResult(body.id, toolError(42901, 'rate_limited_request',
          '本轮工具调用次数已达上限，请结束本轮后重试', true)));
      }
      rateCounters.set(requestId, used + 1);

      // 契约 8：同一 sessionId 每秒最多 2 次（sessionLimitPerSecond=0 时禁用，仅测试）
      if (sessionLimitPerSecond > 0) {
        const now = Date.now();
        const recent = (sessionCalls.get(sessionId) ?? []).filter(timestamp => now - timestamp < 1000);
        if (recent.length >= sessionLimitPerSecond) {
          state.lastStatus = 200;
          return sseResponse(res, failureResult(body.id, toolError(42901, 'rate_limited_session',
            '会话调用过于频繁，请稍后再试', true)));
        }
        recent.push(now);
        sessionCalls.set(sessionId, recent);
      }

      const toolName = String(params.name ?? '');
      const toolArgs = (params.arguments ?? {});
      const delayMs = Number(toolArgs.__delayMs ?? 0); // 仅测试用：模拟慢端点
      if (delayMs > 0) await new Promise(resolve => setTimeout(resolve, delayMs));
      if (res.writableEnded || res.destroyed) return;
      state.lastStatus = 200;
      try {
        return sseResponse(res, successResult(body.id, executeTool(toolName, toolArgs, { offlineProductIds, items: options.products })));
      } catch (error) {
        const detail = error && typeof error === 'object' && 'code' in error && 'type' in error
          ? error
          : toolError(50000, 'internal_error', String(error?.message ?? error), true);
        return sseResponse(res, failureResult(body.id, detail));
      }
    });
  });

  server.listen(options.port ?? 0, options.host ?? '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const port = address && typeof address !== 'string' ? address.port : 0;
  return {
    server,
    port,
    url: `http://127.0.0.1:${port}`,
    state,
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

// 直接运行时启动独立服务并打印监听端口
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mock = await createMockCatalogMcpServer({
    host: process.env.MOCK_HOST ?? '127.0.0.1',
    port: process.env.MOCK_PORT ? Number(process.env.MOCK_PORT) : 0,
  });
  console.log(`[mock-catalog-mcp] listening on ${mock.url}/mcp/assistant (MOCK_TOKEN=${process.env.MOCK_TOKEN ?? 'dev-token'})`);
  console.log('[mock-catalog-mcp] 按 Ctrl+C 停止');
}
