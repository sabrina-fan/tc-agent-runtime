import { pauseHistoryMedia, renderHistoryMedia } from './media.js';
const $ = id => document.getElementById(id);
const form = $('search-form'),
  input = $('question'),
  searchButton = $('search-button');
const dialog = $('context-dialog'),
  contextBody = $('context-messages');
const narrow = matchMedia('(max-width: 1000px)');
const date = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});
const fmt = time => date.format(new Date(time));
let ready = false,
  snapshot,
  searching = false,
  searchController,
  searchSequence = 0;
let contextController,
  contextSequence = 0,
  lastTrigger;
const node = (tag, className, text) => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
};
function action(text, fn, className = 'button compact') {
  const button = node('button', className, text);
  button.type = 'button';
  button.addEventListener('click', fn);
  return button;
}
const errorCopy = {
  HISTORY_BUSY: '当前检索较多，请稍后重试。',
  HISTORY_SOURCE_UNAVAILABLE: '会话来源资料尚未准备好，请同步来源后重试。',
  HISTORY_SOURCE_VERSION_MISMATCH: '来源映射与当前知识库版本不一致，请同步来源后重试。',
  HISTORY_SOURCE_INVALID: '原文与来源映射未通过核对，请检查资料后重试。',
  HISTORY_CONVERSATION_NOT_FOUND: '未找到对应原会话，请重新检索后再打开。',
  INVALID_REQUEST: '请输入 1–4000 个字符的问题。',
};
async function request(path, options = {}) {
  const response = await fetch(`/internal/history/v1/${path}`, { cache: 'no-store', ...options });
  let body;
  try {
    body = await response.json();
  } catch {
    throw new Error('服务返回异常，请稍后重试。');
  }
  if (!response.ok) throw new Error(errorCopy[body.code] || '检索服务暂时不可用，请重试。');
  return body;
}
function status(text, error = false, retry) {
  const el = $('status');
  el.replaceChildren(node('span', '', text));
  el.classList.toggle('error', error);
  if (retry) el.append(action('重试', retry));
}
function studentIdentity(person) {
  const details = node('details', 'identity');
  details.append(node('summary', '', '学员 ID'), node('code', '', person.id));
  return details;
}
function messageView(message, teacher, matched = false) {
  const box = node('article', `message${matched ? ' matched' : ''}`),
    meta = node('div', 'message-meta');
  if (matched) box.dataset.matched = 'true';
  meta.append(node('span', 'message-role', message.role === '老师' ? `老师 · ${teacher.name}` : '学员'));
  const time = node('time', '', fmt(message.time));
  time.dateTime = message.time;
  meta.append(time);
  if (matched) meta.append(node('span', 'matched-label', '命中片段'));
  box.append(meta);
  const media = renderHistoryMedia(message);
  if (media) box.append(media);
  if (!media || message.type === 'voice') box.append(node('div', 'message-text', message.text));
  return box;
}
function renderResults(data) {
  const host = $('results');
  pauseHistoryMedia(host);
  host.replaceChildren();
  $('result-heading').hidden = false;
  $('result-title').textContent = `相关历史片段 · ${data.results.length} 条`;
  $('result-query').textContent = `本次查询：${data.question}`;
  if (!data.results.length) {
    const empty = node('div', 'empty');
    empty.append(node('h2', '', '没有检索到片段'), node('p', '', '可以调整问题后再次搜索。'));
    host.append(empty);
    return;
  }
  for (const result of data.results) {
    const card = node('article', 'fragment');
    card.dataset.fragment = result.fragmentId;
    const header = node('header', 'fragment-header'),
      title = node('div', 'fragment-title');
    title.append(
      node('span', 'rank', String(result.rank).padStart(2, '0')),
      node('h2', '', `${result.teacher.name} ↔ ${result.student.displayName}`),
      node('span', 'fragment-id', result.fragmentId),
    );
    const controls = node('div', 'fragment-controls');
    const show = action('查看原会话', event => {
      lastTrigger = event.currentTarget;
      void loadContext(result);
    });
    controls.append(studentIdentity(result.student), show);
    header.append(title, node('p', 'meta', `${fmt(result.start)} — ${fmt(result.end)}`), controls);
    const preview = node(
      'div',
      'preview',
      result.messages
        .slice(0, 3)
        .map(m => `${m.role}：${m.text}`)
        .join('\n'),
    );
    const details = node('details'),
      summary = node('summary', '', `展开片段原文 · ${result.messages.length} 条消息`),
      body = node('div', 'fragment-messages');
    for (const message of result.messages) body.append(messageView(message, result.teacher));
    details.append(summary, body);
    details.addEventListener('toggle', () => {
      if (!details.open) pauseHistoryMedia(body);
      preview.hidden = details.open;
      summary.textContent = `${details.open ? '收起' : '展开'}片段原文 · ${result.messages.length} 条消息`;
    });
    card.append(header, preview, details);
    host.append(card);
  }
}
function loadingResults() {
  const host = $('results');
  host.replaceChildren();
  for (let i = 0; i < 3; i++) {
    const box = node('div', 'skeleton');
    box.setAttribute('aria-hidden', 'true');
    box.append(node('span'), node('span'), node('span'));
    host.append(box);
  }
}
function setSearching(value) {
  searching = value;
  searchButton.disabled = value || !ready;
  searchButton.textContent = value ? '正在检索…' : '搜索历史对话';
  $('cancel-search').hidden = !value;
  $('results-section').setAttribute('aria-busy', String(value));
}
async function search() {
  const question = input.value.trim();
  if (!question || !ready) return;
  searchController?.abort();
  const controller = new AbortController();
  searchController = controller;
  const sequence = ++searchSequence;
  setSearching(true);
  status(snapshot ? '正在搜索新问题，下方暂时保留上次结果。' : '正在检索历史对话…');
  if (!snapshot) loadingResults();
  try {
    const data = await request('search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Scrm-History': '1' },
      body: JSON.stringify({ question }),
      signal: controller.signal,
    });
    if (sequence !== searchSequence) return;
    closeContext();
    snapshot = data;
    renderResults(data);
    status(`已返回 ${data.results.length} 个片段 · 检索 ${Math.round(data.elapsedMs)} ms · 按相关性排序`);
  } catch (error) {
    if (sequence !== searchSequence) return;
    if (!snapshot) $('results').replaceChildren();
    if (error.name === 'AbortError')
      status(snapshot ? '已取消等待，保留上次结果。' : '已取消等待，可以修改问题后再搜索。');
    else status(error.message + (snapshot ? ' 下方保留上次查询结果。' : ''), true, () => void search());
  } finally {
    if (sequence === searchSequence) setSearching(false);
  }
}
function openDialog() {
  $('context-placeholder').hidden = true;
  if (!dialog.open) {
    if (narrow.matches) dialog.showModal();
    else dialog.show();
  }
}
function clearSelection() {
  for (const el of document.querySelectorAll('.fragment.selected')) el.classList.remove('selected');
}
function closeContext() {
  pauseHistoryMedia(dialog);
  contextSequence++;
  contextController?.abort();
  if (dialog.open) dialog.close();
  $('context-placeholder').hidden = false;
  clearSelection();
}
function contextNotice(text, error = false, retry) {
  const el = $('context-status');
  el.replaceChildren(node('span', error ? 'error-copy' : '', text));
  if (retry) el.append(action('重试', retry));
}
async function loadContext(result, cursor) {
  pauseHistoryMedia();
  contextController?.abort();
  contextController = new AbortController();
  const sequence = ++contextSequence;
  openDialog();
  clearSelection();
  for (const el of document.querySelectorAll('.fragment'))
    el.classList.toggle('selected', el.dataset.fragment === result.fragmentId);
  $('context-title').textContent = `${result.teacher.name} ↔ ${result.student.displayName}`;
  $('context-info').replaceChildren(
    studentIdentity(result.student),
    node('p', 'meta', `片段 ${result.fragmentId} · 高亮对应原始消息`),
  );
  contextBody.replaceChildren();
  $('context-footer').replaceChildren();
  contextNotice('正在读取原会话…');
  try {
    const params = new URLSearchParams({ fragmentId: result.fragmentId });
    if (cursor !== undefined) params.set('cursor', String(cursor));
    const data = await request(`conversations/${encodeURIComponent(result.conversationId)}?${params}`, {
      signal: contextController.signal,
    });
    if (sequence !== contextSequence) return;
    contextNotice('');
    $('context-info').append(node('p', 'meta', `${fmt(data.start)} — ${fmt(data.end)} · 已保存的会话快照`));
    for (const message of data.messages) contextBody.append(messageView(message, data.teacher, message.matched));
    const p = data.pagination,
      footer = $('context-footer'),
      actions = node('div', 'page-actions');
    const previous = action('更早的消息', () => void loadContext(result, p.previousCursor));
    previous.disabled = p.previousCursor === undefined;
    const focus = action('定位命中', () => void loadContext(result, p.focusCursor));
    const next = action('更晚的消息', () => void loadContext(result, p.nextCursor));
    next.disabled = p.nextCursor === undefined;
    actions.append(previous, focus, next);
    footer.append(node('span', '', `第 ${p.from}–${p.to} 条 / 共 ${p.total} 条`), actions);
    requestAnimationFrame(() => {
      if (sequence !== contextSequence) return;
      const target = contextBody.querySelector('[data-matched]');
      contextBody.scrollTop = target
        ? contextBody.scrollTop +
          target.getBoundingClientRect().top -
          contextBody.getBoundingClientRect().top -
          contextBody.clientHeight / 3
        : 0;
    });
  } catch (error) {
    if (sequence !== contextSequence || error.name === 'AbortError') return;
    contextNotice(error.message, true, () => void loadContext(result, cursor));
  }
}
async function overview() {
  try {
    const data = await request('overview');
    ready = true;
    $('scope').textContent =
      `${data.teachers.join('、')} · ${data.conversations} 个会话 · ${data.fragments} 个片段 · 资料截至 ${fmt(data.snapshot)}`;
    status('输入问题后，最多返回 10 个相关片段。');
  } catch (error) {
    ready = false;
    $('scope').textContent = '资料范围暂时不可用';
    status(error.message, true, () => void overview());
  }
  searchButton.disabled = !ready || searching;
}
form.addEventListener('submit', event => {
  event.preventDefault();
  if (!searching) void search();
});
input.addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault();
    if (!searching) void search();
  }
});
$('cancel-search').addEventListener('click', () => searchController?.abort());
$('close-context').addEventListener('click', closeContext);
dialog.addEventListener('cancel', event => {
  event.preventDefault();
  closeContext();
});
dialog.addEventListener('close', () => {
  lastTrigger?.focus();
});
narrow.addEventListener('change', () => {
  if (!dialog.open) return;
  dialog.close();
  if (narrow.matches) dialog.showModal();
  else dialog.show();
});
void overview();
