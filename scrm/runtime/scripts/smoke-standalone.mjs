// 独立冒烟脚本（零依赖，Node 18+）：对小它 MCP 端点跑三个只读工具。
// 用法：node smoke-standalone.mjs <base-url> <token>
const [base, token] = process.argv.slice(2);
if (!base || !token) { console.error('用法: node smoke-standalone.mjs <url> <token>'); process.exit(1); }

let failed = 0;
async function callTool(name, args, id) {
  const res = await fetch(`${base}/mcp/assistant`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
      'x-request-id': `smoke-${id}`,
      'x-session-id': `smoke-sess-${id}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
  const text = await res.text();
  const dataLine = text.split('\n').find(l => l.startsWith('data:'));
  if (!dataLine) throw new Error(`无 SSE data 行: ${text.slice(0, 200)}`);
  const payload = JSON.parse(dataLine.slice(5).trim());
  if (payload.error) throw new Error(`JSON-RPC 错误: ${JSON.stringify(payload.error)}`);
  const result = payload.result;
  if (result.isError) throw new Error(`工具错误: ${JSON.stringify(result.structuredContent ?? result.content)}`);
  return result.structuredContent ?? result.content;
}

try {
  const sections = await callTool('list_sections', {}, 1);
  const list = sections.sections ?? [];
  console.log(`✓ list_sections: ${list.length} 个分区 ->`, JSON.stringify(list.slice(0, 4).map(s => ({ id: s.id, name: s.name, count: s.productCount }))));
} catch (e) { failed++; console.error('✗ list_sections:', e.message); }

let probeId = null;
try {
  const search = await callTool('search_products', { query: '猫砂', limit: 3 }, 2);
  const items = search.items ?? [];
  console.log(`✓ search_products: 命中 ${items.length} 条 (limit=${search.limit})`);
  for (const it of items.slice(0, 2)) console.log(`  - id=${it.id} ${it.title} 售价=${it.salePriceYuan}元(${it.salePriceCents}分)`);
  if (items[0]) probeId = items[0].id;
} catch (e) { failed++; console.error('✗ search_products:', e.message); }

try {
  const id = probeId ?? 1;
  const detail = await callTool('get_product', { id }, 3);
  console.log(`✓ get_product(id=${id}):`, JSON.stringify(detail).slice(0, 260));
} catch (e) { failed++; console.error('✗ get_product:', e.message); }

console.log(failed === 0 ? '\n冒烟全部通过 ✓' : `\n冒烟失败 ${failed}/3`);
process.exit(failed === 0 ? 0 : 1);
