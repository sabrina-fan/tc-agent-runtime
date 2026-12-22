// 冒烟脚本（票 6 收尾）：对真实小它 MCP 端点做连通性验证，三个只读工具各调一次。
// 凭据从 scrm/runtime/.env 读取（gitignored），绝不写进仓库。
import { readFileSync } from 'node:fs';
import { createCatalogMcpClient } from '../src/catalog-mcp.ts';

// ---- 极简 .env 解析 ----
const envText = readFileSync(new URL('../.env', import.meta.url), 'utf8');
for (const line of envText.split('\n')) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].trim();
}

const url = process.env.CATALOG_MCP_URL;
const token = process.env.CATALOG_MCP_TOKEN;
if (!url || !token) {
  console.error('缺少 CATALOG_MCP_URL / CATALOG_MCP_TOKEN（scrm/runtime/.env）');
  process.exit(1);
}
console.log('目标端点:', url);

const client = createCatalogMcpClient({
  url,
  token,
  requestId: `smoke-${Date.now()}`,
  sessionId: `smoke-session-${Date.now()}`,
  logger: message => console.log('[mcp]', message),
});

let failed = 0;

// 1) list_sections
const sections = await client.callTool('list_sections', {});
if (sections.ok) {
  const data = sections.data;
  console.log(`✓ list_sections: ${data?.sections?.length ?? 0} 个分区`);
  console.log('  ', JSON.stringify(data?.sections?.slice(0, 3)));
} else {
  failed++;
  console.error('✗ list_sections 失败:', sections.error);
}

// 2) search_products
const search = await client.callTool('search_products', { query: '猫砂', limit: 3 });
if (search.ok) {
  const items = search.data?.items ?? [];
  console.log(`✓ search_products: 命中 ${items.length} 条（limit=${search.data?.limit}）`);
  for (const item of items.slice(0, 2)) {
    console.log(`  - id=${item.id} ${item.title} 价格=${item.salePriceYuan ?? item.salePriceCents}分 上架=${item.status ?? item.online ?? '?'}`);
  }
} else {
  failed++;
  console.error('✗ search_products 失败:', search.error);
}

// 3) get_product（用搜索命中的第一个 id；没有就用 1 兜底探活）
const probeId = search.ok ? (search.data?.items?.[0]?.id ?? 1) : 1;
const detail = await client.callTool('get_product', { id: probeId });
if (detail.ok) {
  console.log(`✓ get_product(id=${probeId}): ${JSON.stringify(detail.data).slice(0, 200)}`);
} else {
  // 商品不存在/下架不算冒烟失败，但要有信息
  failed++;
  console.error(`✗ get_product(id=${probeId}) 失败:`, detail.error);
}

if (failed === 0) {
  console.log('\n冒烟通过：端点可达、令牌有效、IP 白名单放行、三个工具均正常返回。');
} else {
  console.log(`\n冒烟失败：${failed} 个工具调用异常，请对照上方错误排查（401=令牌/IP 白名单问题）。`);
  process.exit(1);
}
