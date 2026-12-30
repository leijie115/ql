/**
 * 皮皮虾数据抓取
 * - 拦截推荐流接口，尝试上报 feed 中已携带的热评
 * - 拦截评论接口，使用 App 真实返回的评论数据上报到本地 ppx 服务器
 * 配合 ppx.plugin 使用，参数通过 [Argument] 配置
 */

const MIN_STAT_COMMENT_COUNT = 9;
const MIN_COLLECT_COMMENTS = 9;
const MAX_ACTIVE_COMMENT_REQUESTS = 20;
const MAX_ACTIVE_COMMENT_PAGES = 3;
const COLLECT_MAX_ATTEMPTS = 3;
const NOTIFY_MAX_LEN = 520;
const TG_MESSAGE_MAX_LEN = 3600;
const ENABLE_LOON_NOTIFY = false;
const LARGE_ID_KEYS = '(?:item|cell|root_cell|comment)_id';

// Loon 的响应脚本限时 60 秒。为通知和 $done 预留时间。
const STARTED_AT = Date.now();
const COLLECT_DEADLINE = STARTED_AT + 45000;
const TG_DEADLINE = STARTED_AT + 55000;
let tgLimited = false;
const FEED_CONCURRENCY = 3;

function request(method, opts, deadline = COLLECT_DEADLINE) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return Promise.reject(new Error('PPX deadline exceeded'));
  return new Promise((resolve, reject) => {
    const options = Object.assign({}, opts, { timeout: Math.min(5000, remaining) });
    $httpClient[method](options, (err, resp, data) => {
      if (err || !resp) return reject(new Error('HTTP request failed'));
      resolve({ status: resp.status, body: data });
    });
  });
}

const $ = {
  notify: (title, subtitle, body) => $notification.post(title, subtitle, body),
  done: () => $done({}),
  get: (opts) => request('get', opts),
  post: (opts) => request('post', opts),
};

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncate(value, maxLen) {
  const text = String(value || '');
  if (text.length <= maxLen) return text;
  // 截断处若只留下代理对的前半个编码单元，连它一起去掉。
  const prefix = text.slice(0, maxLen).replace(/[\uD800-\uDBFF]$/, '');
  return `${prefix}...`;
}

function parsePpxJson(body) {
  const text = String(body || '{}');
  const safeText = text.replace(
    new RegExp(`"(${LARGE_ID_KEYS})"\\s*:\\s*(-?\\d{16,})(?=\\s*[,}])`, 'g'),
    '"$1":"$2"'
  );
  return JSON.parse(safeText || '{}');
}

function normalizeId(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value === 'number') {
    if (Number.isSafeInteger(value)) return String(value);
    console.log(`[PPX-DEBUG] 忽略不安全数字 ID: ${value}`);
    return '';
  }
  return String(value);
}

function firstId() {
  for (let i = 0; i < arguments.length; i++) {
    const id = normalizeId(arguments[i]);
    if (id) return id;
  }
  return '';
}

function notifyPPX(subtitle, body) {
  if (!ENABLE_LOON_NOTIFY) return;
  $.notify('皮皮虾', subtitle, truncate(body, NOTIFY_MAX_LEN));
}

function readArgs() {
  if (typeof $argument === 'object' && $argument) {
    if (Array.isArray($argument)) {
      return {
        server_url: $argument[0] || '',
        tg_bot_token: $argument[1] || '',
        tg_chat_id: $argument[2] || '',
      };
    }
    return $argument;
  }
  if (typeof $argument !== 'string') return {};

  try {
    const parsed = JSON.parse($argument);
    if (Array.isArray(parsed)) {
      return {
        server_url: parsed[0] || '',
        tg_bot_token: parsed[1] || '',
        tg_chat_id: parsed[2] || '',
      };
    }
    return parsed || {};
  } catch (_) {}

  const bracketMatch = $argument.match(/^\[(.*)\]$/);
  if (bracketMatch) {
    const parts = bracketMatch[1].split(',').map((part) => part.trim());
    return {
      server_url: parts[0] || '',
      tg_bot_token: parts[1] || '',
      tg_chat_id: parts[2] || '',
    };
  }

  return $argument.split('&').reduce((args, part) => {
    const index = part.indexOf('=');
    if (index === -1) return args;
    const key = decodeURIComponent(part.slice(0, index));
    const value = decodeURIComponent(part.slice(index + 1));
    args[key] = value;
    return args;
  }, {});
}

async function sendTG(botToken, chatId, text) {
  if (!botToken || !chatId || !text || tgLimited) return;
  // 纯文本 POST，避免长诊断被 URL 长度截断，不记录带 token 的 URL。
  const safeText = String(text).replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
  try {
    const resp = await request('post', {
      url: `https://api.telegram.org/bot${botToken}/sendMessage`,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: safeText }),
    }, TG_DEADLINE);
    let result;
    try { result = JSON.parse(resp.body); } catch (_) {}
    if (resp.status !== 200 || !result || result.ok !== true) {
      tgLimited = resp.status === 429 || (result && result.error_code === 429);
      const retry = result && result.parameters && result.parameters.retry_after;
      console.log(`[PPX] TG failed status=${resp.status} code=${result && result.error_code || '-'} retry_after=${retry || '-'}`);
      return false;
    }
    console.log('[PPX] TG ok');
    return true;
  } catch (_) {
    console.log('[PPX] TG failed: network or timeout');
    return false;
  }
}

async function sendTGChunks(botToken, chatId, title, lines) {
  if (!botToken || !chatId || !lines || lines.length === 0) return;
  const chunks = [];
  let current = title || '';

  for (const line of lines) {
    const next = current ? `${current}\n${line}` : line;
    if (next.length > TG_MESSAGE_MAX_LEN && current) {
      chunks.push(current);
      current = `${title || 'PPX 诊断'}\n${line}`;
    } else {
      current = next;
    }
  }

  if (current) chunks.push(current);
  for (let i = 0; i < chunks.length; i++) {
    const prefix = chunks.length > 1 ? `[${i + 1}/${chunks.length}] ` : '';
    const sent = await sendTG(botToken, chatId, `${prefix}${chunks[i]}`);
    if (!sent) break;
  }
}

function getParam(url, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = url.match(new RegExp(`[?&]${escaped}=([^&]+)`));
  return match ? decodeURIComponent(match[1]) : '';
}

function parseQuery(url) {
  const queryIndex = url.indexOf('?');
  if (queryIndex === -1) return {};

  const hashIndex = url.indexOf('#', queryIndex);
  const query = url.slice(queryIndex + 1, hashIndex === -1 ? undefined : hashIndex);
  return query.split('&').reduce((params, part) => {
    if (!part) return params;
    const index = part.indexOf('=');
    const key = decodeURIComponent(index === -1 ? part : part.slice(0, index));
    const value = decodeURIComponent(index === -1 ? '' : part.slice(index + 1));
    params[key] = value;
    return params;
  }, {});
}

function buildQuery(params) {
  return Object.keys(params)
    .filter((key) => params[key] !== undefined && params[key] !== null && params[key] !== '')
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(String(params[key]))}`)
    .join('&');
}

function originOf(url) {
  const match = String(url || '').match(/^https?:\/\/[^/?#]+/);
  return match ? match[0] : 'https://api5-lf.pipix.com';
}

function hostOf(url) {
  return originOf(url).replace(/^https?:\/\//, '');
}

function routeOf(url) {
  const path = String(url || '').replace(/^https?:\/\/[^/]+/, '');
  return path.split('?')[0] || '/';
}

function headerValue(headers, name) {
  const target = String(name || '').toLowerCase();
  for (const key of Object.keys(headers || {})) {
    if (key.toLowerCase() === target) return headers[key];
  }
  return '';
}

function isPpxTraceRequest(url, headers) {
  const host = hostOf(url).toLowerCase();
  const route = routeOf(url).toLowerCase();
  const ua = String(headerValue(headers, 'user-agent')).toLowerCase();

  if (route.indexOf('/bds/rule/table') !== -1) return false;

  return (
    host.indexOf('pipix.com') !== -1 ||
    host.indexOf('snssdk.com') !== -1 ||
    route.indexOf('/bds/') !== -1 ||
    ua.indexOf('super ') !== -1 ||
    ua.indexOf('super/') !== -1 ||
    ua.indexOf('pipix') !== -1
  );
}

function getRequest() {
  return typeof $request === 'object' && $request ? $request : {};
}

function getResponse() {
  return typeof $response === 'object' && $response ? $response : null;
}

function buildCommentUrl(feedUrl, itemId, cellType, offset) {
  const params = parseQuery(feedUrl);
  params.offset = String(offset || 0);
  params.cell_type = String(cellType || 1);
  params.api_version = '1';
  params.cell_id = String(itemId);

  return `${originOf(feedUrl)}/bds/cell/cell_comment/?${buildQuery(params)}`;
}

function buildCommentHeaders(headers, targetUrl, stripSignatures) {
  const bodyHeaders = {
    'content-length': true,
    'content-type': true,
    'x-ss-stub': true,
  };
  const signHeaders = {
    'x-argus': true,
    'x-gorgon': true,
    'x-helios': true,
    'x-khronos': true,
    'x-ladon': true,
    'x-medusa': true,
  };
  const nextHeaders = {};

  Object.keys(headers || {}).forEach((key) => {
    const lower = key.toLowerCase();
    if (bodyHeaders[lower]) return;
    if (stripSignatures && signHeaders[lower]) return;

    nextHeaders[key] = lower === 'host' ? hostOf(targetUrl) : headers[key];
  });

  return nextHeaders;
}

function addImageUrlCandidate(candidates, value) {
  if (!value) return;
  if (typeof value === 'string') {
    candidates.push(value);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item) => addImageUrlCandidate(candidates, item));
    return;
  }
  if (typeof value === 'object') {
    addImageUrlCandidate(candidates, value.url);
    addImageUrlCandidate(candidates, value.main_url);
    addImageUrlCandidate(candidates, value.uri);
  }
}

function expectsAnimatedImage(image) {
  return !!(image && (
    image.is_gif ||
    image.is_animated ||
    image.animated ||
    image.isAnimated ||
    String(image.type || '').toLowerCase() === 'gif' ||
    String(image.format || '').toLowerCase() === 'gif'
  ));
}

function scoreImageUrl(url, image) {
  const text = String(url || '').toLowerCase();
  let score = 0;

  if (expectsAnimatedImage(image) && /\.(gif|webp)(?:[?#]|$)/.test(text)) score += 120;
  if (text.indexOf('image.image') !== -1) score += 90;
  if (/\.(jpe?g|png|webp|gif)(?:[?#]|$)/.test(text)) score += 60;
  if (text.indexOf('logo') !== -1) score -= 25;
  if (text.indexOf('noop') !== -1) score -= 50;
  if (text.indexOf('rsq-v') !== -1) score -= 10;
  if (/\.heic(?:[?#]|$)/.test(text)) score -= 120;

  return score;
}

function imageUrlCandidates(image) {
  const candidates = [];
  addImageUrlCandidate(candidates, image && image.origin_url);
  addImageUrlCandidate(candidates, image && image.original_url);
  addImageUrlCandidate(candidates, image && image.large_image_url);
  addImageUrlCandidate(candidates, image && image.gif_url);
  addImageUrlCandidate(candidates, image && image.animated_url);
  addImageUrlCandidate(candidates, image && image.download_list);
  addImageUrlCandidate(candidates, image && image.url_list);
  addImageUrlCandidate(candidates, image && image.url);

  return Array.from(new Set(candidates.filter((url) => /^https?:\/\//.test(String(url || '')))))
    .sort((a, b) => scoreImageUrl(b, image) - scoreImageUrl(a, image));
}

function firstUrl(image) {
  return imageUrlCandidates(image)[0] || '';
}

function extractImages(item) {
  const note = (item && item.note) || {};
  const multiImage = note.multi_image || [];
  const images = multiImage
    .map((image) => ({
      url: firstUrl(image),
      url_candidates: imageUrlCandidates(image).slice(0, 6),
      is_gif: !!image.is_gif,
    }))
    .filter((image) => image.url);

  if (images.length > 0) return images;

  const coverUrl = firstUrl(item && item.cover);
  return coverUrl ? [{
    url: coverUrl,
    url_candidates: imageUrlCandidates(item && item.cover).slice(0, 6),
    is_gif: !!(item && item.cover && item.cover.is_gif),
  }] : [];
}

function cleanText(text) {
  return String(text || '')
    .replace(/\[b[^\]]*\]/g, '')
    .replace(/\[\/b\]/g, '')
    .trim();
}

function titleOf(item) {
  const note = (item && item.note) || {};
  return cleanText(note.title || note.text || (item && item.content));
}

function safeCount(value) {
  const count = Number(value);
  return Number.isFinite(count) && count > 0 ? count : 0;
}

function maxCount() {
  let count = 0;
  for (let i = 0; i < arguments.length; i++) {
    count = Math.max(count, safeCount(arguments[i]));
  }
  return count;
}

function commentCountOf(cell, item, comments) {
  const info = cell && (cell.comment_info || cell);
  const stats = item && item.stats;
  const cellStats = cell && cell.stats;
  const infoItem = info && info.item;
  const infoStats = infoItem && infoItem.stats;

  return maxCount(
    comments && comments.length,
    item && item.comment_count,
    item && item.comments_count,
    item && item.comment_cnt,
    item && item.reply_count,
    stats && stats.comment_count,
    stats && stats.reply_count,
    cell && cell.comment_count,
    cell && cell.comments_count,
    cell && cell.comment_cnt,
    cell && cell.reply_count,
    cellStats && cellStats.comment_count,
    cellStats && cellStats.reply_count,
    info && info.comment_count,
    info && info.comments_count,
    info && info.comment_cnt,
    info && info.reply_count,
    infoStats && infoStats.comment_count,
    infoStats && infoStats.reply_count
  );
}

function extractComments(cellsOrComments) {
  const seen = {};
  const comments = [];

  (cellsOrComments || []).forEach((cell) => {
    const info = cell && (cell.comment_info || cell);
    if (!info) return;

    const text = cleanText(info.text || info.content);
    const id = firstId(info.comment_id_str, info.comment_id, cell.cell_id_str, cell.cell_id);
    if (!text || seen[id || text]) return;
    if (text.indexOf('type=1') !== -1) return;

    seen[id || text] = true;
    comments.push({ id, text });
  });

  return comments;
}

function extractItemFromComments(cellComments) {
  for (const cell of cellComments || []) {
    const info = cell && cell.comment_info;
    if (info && info.item) return info.item;
  }
  return null;
}

function itemIdOf(item) {
  const id = firstId(item && item.item_id_str, item && item.item_id);
  if (item && !item.item_id_str && item.item_id && !id) {
    console.log(`[PPX-DEBUG] 缺 item_id_str 且 item_id 不安全: item_id=${item.item_id} keys=${Object.keys(item).slice(0, 15).join(',')}`);
  }
  return id;
}

function commentItemIdOf(cell) {
  const info = cell && (cell.comment_info || cell);
  if (!info) return '';
  const item = info.item;

  const sources = [
    { name: 'item.item_id', value: itemIdOf(item) },
    { name: 'info.item_id_str', value: info.item_id_str },
    { name: 'info.root_cell_id_str', value: info.root_cell_id_str },
    { name: 'item.item_id', value: item && item.item_id },
    { name: 'info.item_id', value: info.item_id },
    { name: 'info.root_cell_id', value: info.root_cell_id },
  ];
  let result = '';
  let from = 'unknown';
  let rawValue = '';
  for (const source of sources) {
    result = normalizeId(source.value);
    if (result) {
      from = source.name;
      rawValue = source.value;
      break;
    }
  }

  // [DEBUG] 临时日志：标注哪条来源被命中
  if (result) {
    if (typeof rawValue === 'number') {
      console.log(`[PPX-DEBUG] comment 用了数字: id=${result} from=${from}`);
    }
  }
  return result;
}

function buildPayload(item, comments, source, itemId) {
  const note = (item && item.note) || {};
  // [DEBUG] 临时日志：观察传入的 itemId 与 item 自身的 item_id_str 是否一致
  const fromItem = itemIdOf(item);
  const finalId = firstId(itemId, fromItem);
  if (itemId && fromItem && itemId !== fromItem) {
    console.log(`[PPX-DEBUG] id 不一致: passed=${itemId} fromItem=${fromItem}`);
  }
  if (!finalId) {
    console.log(`[PPX-DEBUG] 空 item_id: source=${source} hasItem=${!!item}`);
  }
  return {
    item_id: finalId,
    title: titleOf(item),
    images: extractImages(item),
    comments,
    source,
  };
}

async function collect(serverUrl, payload) {
  notifyPPX(
    '准备上报',
    `server=${serverUrl.replace(/\/+$/, '')}/collect item=${payload.item_id} images=${payload.images.length} comments=${payload.comments.length} source=${payload.source}`
  );

  const body = JSON.stringify(payload);
  // [DEBUG] 临时日志：截取 body 里 item_id 那一段，看 JSON 里实际是字符串还是数字
  const idMatch = body.match(/"item_id"\s*:\s*("?[^",}]+"?)/);
  console.log(`[PPX-DEBUG] body 实际: item_id_in_body=${idMatch ? idMatch[1] : 'NOT_FOUND'} payload.item_id=${payload.item_id}`);

  const url = serverUrl.replace(/\/+$/, '') + '/collect';
  const options = { url, headers: { 'Content-Type': 'application/json' }, body };
  // 仅对指定上报主机直连，保留自定义服务器和 Telegram 的原有分流。
  if (/^https?:\/\/ppx\.leos\.cyou(?::\d+)?\//i.test(url)) options.node = 'DIRECT';
  let lastError = '';

  for (let attempt = 1; attempt <= COLLECT_MAX_ATTEMPTS; attempt++) {
    try {
      const resp = await $.post(options);

      if (resp.status >= 200 && resp.status < 300) {
        notifyPPX('上报成功', `item=${payload.item_id} status=${resp.status} attempt=${attempt}`);
        return;
      }

      lastError = `collect status=${resp.status} body=${truncate(resp.body, 120)}`;
      const transient = [502, 503, 504].includes(resp.status);
      if (transient && attempt < COLLECT_MAX_ATTEMPTS && Date.now() + 800 * attempt < COLLECT_DEADLINE) {
        notifyPPX(
          '上报重试',
          `item=${payload.item_id} status=${resp.status} attempt=${attempt}/${COLLECT_MAX_ATTEMPTS}`
        );
        await wait(800 * attempt);
        continue;
      }

      notifyPPX(
        '上报失败',
        `status=${resp.status} item=${payload.item_id} body=${truncate(resp.body, 160)}`
      );
      const err = new Error(lastError);
      err.retryable = false;
      throw err;
    } catch (e) {
      lastError = e && e.message ? e.message : String(e);
      if (e && e.retryable === false) {
        throw e;
      }
      if (attempt < COLLECT_MAX_ATTEMPTS && Date.now() + 800 * attempt < COLLECT_DEADLINE) {
        notifyPPX('上报重试', `item=${payload.item_id} error=${truncate(lastError, 80)} attempt=${attempt}/${COLLECT_MAX_ATTEMPTS}`);
        await wait(800 * attempt);
        continue;
      }
      throw new Error(`collect failed after ${attempt} attempts: ${lastError}`);
    }
  }

  throw new Error(lastError || 'collect failed');
}

async function fetchCommentPage(feedUrl, reqHeaders, itemId, cellType, offset) {
  const url = buildCommentUrl(feedUrl, itemId, cellType, offset);
  const attempts = [
    { name: 'reuse', headers: buildCommentHeaders(reqHeaders, url, false) },
    { name: 'clean', headers: buildCommentHeaders(reqHeaders, url, true) },
  ];
  let lastError = '';

  for (const attempt of attempts) {
    try {
      notifyPPX('主动拉评论', `item=${itemId} offset=${offset || 0} mode=${attempt.name} url=${routeOf(url)}`);
      const resp = await $.get({ url, headers: attempt.headers });
      if (resp.status < 200 || resp.status >= 300) {
        throw new Error(`status=${resp.status}`);
      }

      const data = parsePpxJson(resp.body || '{}');
      if (data.status_code !== undefined && data.status_code !== 0) {
        throw new Error(`code=${data.status_code} message=${data.message || ''}`);
      }

      const count = data.data && data.data.cell_comments ? data.data.cell_comments.length : 0;
      notifyPPX('主动拉成功', `item=${itemId} offset=${offset || 0} mode=${attempt.name} comments=${count}`);
      return { data, url, mode: attempt.name, offset: offset || 0 };
    } catch (e) {
      lastError = `${attempt.name}: ${e && e.message ? e.message : e}`;
      notifyPPX('主动拉失败', `item=${itemId} ${lastError}`);
      console.log(`[PPX] comment fetch ${itemId} ${lastError}`);
    }
  }

  throw new Error(lastError || 'comment fetch failed');
}

async function fetchCommentPages(feedUrl, reqHeaders, itemId, cellType, minComments) {
  const pages = [];
  const cellComments = [];
  const seenOffsets = {};
  let offset = 0;

  for (let pageIndex = 0; pageIndex < MAX_ACTIVE_COMMENT_PAGES; pageIndex++) {
    const offsetKey = String(offset || 0);
    if (seenOffsets[offsetKey]) break;
    seenOffsets[offsetKey] = true;

    const page = await fetchCommentPage(feedUrl, reqHeaders, itemId, cellType, offset);
    const data = (page.data && page.data.data) || {};
    const currentComments = data.cell_comments || [];
    const filteredCount = extractComments(cellComments.concat(currentComments)).length;
    const nextOffset = data.offset;

    pages.push({
      mode: page.mode,
      offset: page.offset,
      count: currentComments.length,
      filteredCount,
      hasMore: !!data.has_more,
      nextOffset,
    });
    Array.prototype.push.apply(cellComments, currentComments);

    if (filteredCount >= minComments || !data.has_more) break;
    if (nextOffset === undefined || nextOffset === null || String(nextOffset) === '' || String(nextOffset) === offsetKey) break;

    offset = nextOffset;
  }

  notifyPPX(
    '主动拉汇总',
    `item=${itemId} pages=${pages.length} comments=${extractComments(cellComments).length}/${minComments}`
  );

  return {
    cellComments,
    pages,
    mode: pages.map((page) => `${page.mode}@${page.offset}`).join(',') || 'unknown',
  };
}

function buildFeedDebugLines(summary, diagnostics) {
  const lines = [
    `host=${summary.host} route=${summary.route}`,
    `feed=${summary.total} item=${diagnostics.length} 评论卡=${summary.commentCellCount} 候选=${summary.candidateCount} 主动=${summary.activeTried}/${summary.activeTargetCount} 上报=${summary.successCount} 失败=${summary.failedCount} 超时跳过=${summary.timedOut}`,
  ];

  diagnostics.forEach((row, index) => {
    const title = truncate(String(row.title || '(无标题)').replace(/\s+/g, ' '), 56);
    const detailText = row.detailAttempted
      ? `详情comment=${row.detailRawComments}/${row.detailFilteredComments} 页=${row.detailPages || 0}${row.detailOffsets ? `(${row.detailOffsets})` : ''}`
      : '详情comment=未拉取';
    const errorText = row.error ? ` 失败=${truncate(row.error, 80)}` : '';
    lines.push(
      `${index + 1}. ${row.id} 图=${row.imageCount} stats=${row.commentCount} comment数组=${row.feedRawComments}/${row.feedFilteredComments} ${detailText} 状态=${row.status}${errorText} 标题=${title}`
    );
  });

  return lines;
}

async function handleFeed(feedData, serverUrl, reqUrl, reqHeaders) {
  const items = (feedData.data && feedData.data.data) || [];
  const itemById = {};
  const cellTypeById = {};
  const commentsByItemId = {};
  const commentCountByItemId = {};
  const diagnostics = [];
  let commentCellCount = 0;

  notifyPPX(
    'Feed 响应已抓到',
    `items=${items.length} host=${hostOf(reqUrl)} server=${serverUrl || '未配置'}`
  );

  function addComments(itemId, comments) {
    if (!itemId || !comments || comments.length === 0) return;
    commentsByItemId[itemId] = (commentsByItemId[itemId] || []).concat(comments);
  }

  function addCommentCount(itemId, count) {
    if (!itemId || !count) return;
    commentCountByItemId[itemId] = Math.max(commentCountByItemId[itemId] || 0, count);
  }

  for (const cell of items) {
    const item = cell && cell.item;
    if (item && cell.cell_type === 1) {
      const id = firstId(itemIdOf(item), cell.cell_id_str, cell.cell_id);
      if (id) itemById[id] = item;
      if (id) cellTypeById[id] = cell.cell_type || item.item_cell_type || item.item_type || 1;
      addComments(id, item.comments || []);
      addCommentCount(id, commentCountOf(cell, item, item.comments || []));
      continue;
    }

    if (cell && cell.comment_info) {
      commentCellCount++;
      const id = commentItemIdOf(cell);
      if (id && !itemById[id] && cell.comment_info.item) {
        itemById[id] = cell.comment_info.item;
      }
      if (id && !cellTypeById[id]) {
        cellTypeById[id] = cell.comment_info.root_cell_type || 1;
      }
      addComments(id, [cell]);
      addCommentCount(id, commentCountOf(cell, cell.comment_info.item, [cell]));
    }
  }

  let successCount = 0;
  let candidateCount = 0;
  let activeTried = 0;
  let activeFetched = 0;
  let activeFailed = 0;
  let collectFailed = 0;
  const activeTargets = [];
  const readyTargets = [];

  for (const id in itemById) {
    const item = itemById[id];
    const images = extractImages(item);
    const feedRawComments = commentsByItemId[id] || [];
    const comments = extractComments(commentsByItemId[id] || []);
    const commentCount = Math.max(commentCountByItemId[id] || 0, commentCountOf(null, item, comments));
    const diagnostic = {
      id,
      title: titleOf(item),
      imageCount: images.length,
      commentCount,
      feedRawComments: feedRawComments.length,
      feedFilteredComments: comments.length,
      detailAttempted: false,
      detailRawComments: 0,
      detailFilteredComments: 0,
      detailPages: 0,
      detailOffsets: '',
      status: '待判断',
      error: '',
    };
    diagnostics.push(diagnostic);

    if (images.length === 0) {
      diagnostic.status = '跳过:无图片';
      continue;
    }

    if (commentCount < MIN_STAT_COMMENT_COUNT) {
      diagnostic.status = `跳过:stats<${MIN_STAT_COMMENT_COUNT}`;
      continue;
    }

    candidateCount++;

    if (comments.length >= MIN_COLLECT_COMMENTS) {
      readyTargets.push({ id, item, comments, diagnostic });
      continue;
    }

    diagnostic.status = '待主动拉详情';
    activeTargets.push({ id, item, cellType: cellTypeById[id] || 1, commentCount, diagnostic });
  }

  notifyPPX(
    'Feed 候选统计',
    `帖子=${Object.keys(itemById).length} 评论卡=${commentCellCount} stats>=${MIN_STAT_COMMENT_COUNT} 候选=${candidateCount} 需主动=${activeTargets.length}`
  );

  // 优先处理已有评论的帖子。每个帖子内的分页、重试仍按顺序进行。
  const queue = readyTargets.concat(activeTargets.slice(0, MAX_ACTIVE_COMMENT_REQUESTS));
  let next = 0;
  async function worker() {
    while (next < queue.length && Date.now() < COLLECT_DEADLINE) {
      await processTarget(queue[next++]);
    }
  }

  async function processTarget(target) {
    if (target.comments) {
      try {
        await collect(serverUrl, buildPayload(target.item, target.comments, 'feed', target.id));
        successCount++;
        target.diagnostic.status = 'feed上报成功';
      } catch (e) {
        collectFailed++;
        target.diagnostic.status = 'feed上报失败';
        target.diagnostic.error = e && e.message ? e.message : String(e);
      }
      return;
    }

    activeTried++;
    let uploading = false;
    try {
      notifyPPX('准备主动拉评论', `item=${target.id} stats=${target.commentCount}`);
      const page = await fetchCommentPages(reqUrl, reqHeaders, target.id, target.cellType, MIN_COLLECT_COMMENTS);
      const cellComments = page.cellComments || [];
      const comments = extractComments(cellComments);
      const item = extractItemFromComments(cellComments) || target.item;
      const payload = buildPayload(item, comments, `active_comment:${page.mode}`);
      payload.item_id = payload.item_id || target.id;
      target.diagnostic.detailAttempted = true;
      target.diagnostic.detailRawComments = cellComments.length;
      target.diagnostic.detailFilteredComments = comments.length;
      target.diagnostic.detailPages = page.pages.length;
      target.diagnostic.detailOffsets = page.pages.map((item) => `${item.offset}:${item.count}`).join(',');

      if (payload.images.length === 0 || payload.comments.length < MIN_COLLECT_COMMENTS) {
        target.diagnostic.status = payload.images.length === 0 ? '跳过:详情无图片' : '跳过:详情评论不足';
        target.diagnostic.error = `images=${payload.images.length} comments=${payload.comments.length}`;
        notifyPPX(
          '主动评论不足',
          `item=${target.id} images=${payload.images.length} comments=${payload.comments.length}`
        );
        console.log(`[PPX] comment fetch ${target.id} not enough images=${payload.images.length} comments=${payload.comments.length}`);
        return;
      }

      uploading = true;
      await collect(serverUrl, payload);
      activeFetched++;
      successCount++;
      target.diagnostic.status = '主动上报成功';
    } catch (e) {
      if (uploading) collectFailed++;
      else activeFailed++;
      target.diagnostic.detailAttempted = true;
      target.diagnostic.status = uploading ? '主动上报失败' : '主动拉取失败';
      target.diagnostic.error = e && e.message ? e.message : String(e);
      notifyPPX('主动处理失败', `item=${target.id} ${e && e.message ? e.message : e}`);
      console.log(`[PPX] ${target.diagnostic.status} item=${target.id}`);
    }
  }

  await Promise.all(Array.from({ length: Math.min(FEED_CONCURRENCY, queue.length) }, worker));
  const timedOut = queue.length - next;
  queue.slice(next).forEach((target) => {
    target.diagnostic.status = '未处理:耗时超限';
  });
  if (timedOut) console.log(`[PPX] deadline skipped=${timedOut}`);

  activeTargets.slice(MAX_ACTIVE_COMMENT_REQUESTS).forEach((target) => {
    if (target.diagnostic.status === '待主动拉详情') {
      target.diagnostic.status = '未拉取:超过主动上限';
    }
  });

  notifyPPX(
    'Feed 已拦截',
    `共 ${items.length} 条，评论卡 ${commentCellCount} 条，stats>=${MIN_STAT_COMMENT_COUNT} 候选 ${candidateCount} 条，主动 ${activeTried}/${activeTargets.length} 条，上报 ${successCount} 条，失败 ${activeFailed + collectFailed} 条`
  );

  const summary = {
    host: hostOf(reqUrl),
    route: routeOf(reqUrl),
    successCount,
    candidateCount,
    total: items.length,
    commentCellCount,
    activeTried,
    activeTargetCount: activeTargets.length,
    activeFetched,
    activeFailed,
    collectFailed,
    failedCount: activeFailed + collectFailed,
    timedOut,
  };

  console.log(`[PPX] feed ${JSON.stringify(summary)} elapsed=${Date.now() - STARTED_AT}ms`);
  return {
    debugTitle: '皮皮虾 Feed 抓取诊断',
    debugLines: buildFeedDebugLines(summary, diagnostics),
    successCount,
    candidateCount,
    total: items.length,
    commentCellCount,
    activeTried,
    activeFetched,
    activeFailed,
    collectFailed,
  };
}

async function handleComments(commentData, serverUrl, reqUrl) {
  const data = commentData.data || {};
  const cellComments = data.cell_comments || [];
  const comments = extractComments(cellComments);
  const item = extractItemFromComments(cellComments);
  const itemId = firstId(getParam(reqUrl, 'cell_id'), item && item.item_id_str, item && item.item_id);
  const offset = getParam(reqUrl, 'offset') || '0';

  notifyPPX(
    '评论响应已抓到',
    `cell=${itemId} offset=${offset} raw=${cellComments.length} filtered=${comments.length}`
  );

  if (offset !== '0') {
    notifyPPX('评论分页跳过', `cell=${itemId} offset=${offset}`);
    return { skipped: true, reason: 'offset' };
  }

  if (!item) {
    notifyPPX('评论无正文', `cell=${itemId} comments=${comments.length}`);
    return { skipped: true, reason: 'no_item' };
  }

  const payload = buildPayload(item, comments, 'comment');
  payload.item_id = payload.item_id || itemId;

  if (payload.images.length === 0 || payload.comments.length < MIN_COLLECT_COMMENTS) {
    notifyPPX(
      '评论不足',
      `cell=${payload.item_id} images=${payload.images.length} comments=${payload.comments.length}`
    );
    return { skipped: true, reason: 'not_enough' };
  }

  await collect(serverUrl, payload);
  notifyPPX('评论上报完成', `cell=${payload.item_id} comments=${payload.comments.length}`);
  return { successCount: 1, itemId: payload.item_id, comments: payload.comments.length };
}

async function main() {
  const req = getRequest();
  const resp = getResponse();
  const args = readArgs();
  const serverUrl = args.server_url || '';
  const tgBotToken = args.tg_bot_token || '';
  const tgChatId = args.tg_chat_id || '';
  const reqUrl = req.url || '';
  console.log(`[PPX] hit ${hostOf(reqUrl)}${routeOf(reqUrl)} body=${resp && resp.body ? resp.body.length : 0}`);

  if (/^https?:\/\/neverssl\.com\/ppx-debug/.test(reqUrl)) {
    notifyPPX(
      '脚本触发',
      `method=${req.method || 'n/a'} url=${routeOf(reqUrl)} response=${resp ? 'yes' : 'no'} server=${serverUrl || '未配置'} body=${resp && resp.body ? resp.body.length : 0}`
    );
    notifyPPX('测试命中', `response=${resp ? 'yes' : 'no'} status=${resp && resp.status ? resp.status : 'n/a'}`);
    return;
  }

  if (!isPpxTraceRequest(reqUrl, req.headers || {})) {
    return;
  }

  notifyPPX(
    '脚本触发',
    `method=${req.method || 'n/a'} url=${routeOf(reqUrl)} response=${resp ? 'yes' : 'no'} server=${serverUrl || '未配置'} body=${resp && resp.body ? resp.body.length : 0}`
  );

  if (!resp) {
    notifyPPX(
      '请求已抓到',
      `host=${hostOf(reqUrl)} route=${routeOf(reqUrl)} ua=${truncate(headerValue(req.headers, 'user-agent'), 140)}`
    );
    return;
  }

  const isTargetResponse =
    /\/bds\/cell\/cell_comment\//.test(reqUrl) || /\/bds\/feed\/stream/.test(reqUrl);
  if (!isTargetResponse && /(pipix|snssdk)\.com\//.test(reqUrl)) {
    notifyPPX(
      '域名响应命中',
      `host=${hostOf(reqUrl)} route=${routeOf(reqUrl)} body=${resp && resp.body ? resp.body.length : 0}`
    );
    return;
  }

  if (!serverUrl) {
    console.log('[PPX] missing server_url');
    notifyPPX('配置缺失', '请在插件参数中填写服务器地址');
    return;
  }

  try {
    const body = parsePpxJson(resp.body || '{}');
    let result;

    notifyPPX(
      '响应解析成功',
      `route=${routeOf(reqUrl)} status_code=${body.status_code === undefined ? 'n/a' : body.status_code}`
    );

    if (/\/bds\/cell\/cell_comment\//.test(reqUrl)) {
      result = await handleComments(body, serverUrl, reqUrl);
    } else if (/\/bds\/feed\/stream/.test(reqUrl)) {
      result = await handleFeed(body, serverUrl, reqUrl, req.headers || {});
    } else {
      result = { skipped: true, reason: 'unknown_url' };
    }

    if (!tgBotToken || !tgChatId) console.log('[PPX] TG not configured');
    if (result && result.debugLines) {
      await sendTGChunks(tgBotToken, tgChatId, result.debugTitle, result.debugLines);
    }

    if (result && result.successCount > 0) {
      const successSummary = Object.assign({}, result);
      delete successSummary.debugTitle;
      delete successSummary.debugLines;
      await sendTG(tgBotToken, tgChatId, `皮皮虾抓取成功：${JSON.stringify(successSummary)}`);
    }
  } catch (e) {
    const message = e && e.message ? e.message : String(e);
    console.log('[PPX] processing failed');
    notifyPPX('脚本异常', message);
    await sendTG(tgBotToken, tgChatId, `皮皮虾脚本异常: ${message}`);
  }
}

// 参数解析等早期错误同样要释放原响应。
main().catch(() => console.log('[PPX] script failed')).then(() => $.done());
