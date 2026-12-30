const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const plugin = fs.readFileSync(path.join(__dirname, 'ppx.plugin'), 'utf8');
const script = new vm.Script(fs.readFileSync(path.join(__dirname, 'ppx.js'), 'utf8'));
const comments = Array.from({ length: 9 }, (_, i) => ({ text: 'reply ' + i }));
const feed = (n) => ({ data: { data: Array.from({ length: n }, (_, i) => ({
  cell_type: 1,
  item: {
    item_id_str: '90000000000000000' + i, cover: { url: 'https://example.org/i.jpg' },
    comment_count: 9, comments: i === 0 ? comments : [],
  },
})) } });

async function run({ url = 'https://api3-lf.pipix.com/bds/feed/stream/v2/?private=hidden',
  body = feed(1), server = 'https://ppx.leos.cyou', tg = true, respond = () => null } = {}) {
  const requests = [], logs = [];
  let done = 0, pending = 0, peak = 0, clock = 0;
  const mock = (method) => (opts, cb) => {
    const started = clock;
    requests.push({ method, ...opts });
    peak = Math.max(peak, ++pending);
    setImmediate(() => {
      pending--;
      const reply = respond(opts) || {};
      clock = Math.max(clock, started + (reply.ms || 0));
      cb(reply.err, { status: reply.status || 200 }, JSON.stringify(reply.body ||
        (method === 'get' ? { data: { cell_comments: comments } } : { ok: true })));
    });
  };
  await script.runInNewContext({
    $request: { url, headers: {} }, $response: { body: JSON.stringify(body) },
    $httpClient: { get: mock('get'), post: mock('post') },
    $argument: [server, tg ? 'fake-secret' : '', '123'],
    $done: () => { done++; }, console: { log: line => logs.push(line) },
    Date: { now: () => clock }, setTimeout: (cb, ms) => { clock += ms; setImmediate(cb); },
  });
  assert.equal(done, 1);
  assert.equal(pending, 0);
  assert.doesNotMatch(logs.join('\n'), /fake-secret|private=hidden/);
  return { requests, logs: logs.join('\n'), peak };
}

test('match both API families and only the exact collector domain for DIRECT', () => {
  const rules = Array.from(plugin.matchAll(/^http-response (\S+)/gm), m => new RegExp(m[1]));
  assert.equal(rules.length, 2);
  for (const host of ['api3', 'api3-lf', 'api5', 'api5-hl']) {
    assert.ok(rules[0].test('https://' + host + '.pipix.com/bds/feed/stream/v2/'));
    assert.ok(rules[1].test('https://' + host + '.pipix.com/bds/cell/cell_comment/'));
  }
  for (const host of ['api30.pipix.com', 'api4.pipix.com', 'api3.pipix.com.example.org']) {
    assert.ok(!rules[0].test('https://' + host + '/bds/feed/stream/'));
  }
  assert.match(plugin, /^DOMAIN,ppx\.leos\.cyou,DIRECT$/m);
  assert.match(plugin, /hostname = api3\.pipix\.com, api3-\*\.pipix\.com, api5\.pipix\.com, api5-\*\.pipix\.com/);
});

test('bound concurrency and preserve each id, host, and notification routing', async () => {
  const { requests, logs, peak } = await run({ body: feed(8) });
  assert.equal(peak, 3);
  const uploads = requests.filter(r => r.url.endsWith('/collect'));
  assert.equal(uploads.length, 8);
  assert.equal(new Set(uploads.map(r => JSON.parse(r.body).item_id)).size, 8);
  assert.ok(uploads.every(r => r.node === 'DIRECT'));
  assert.equal(requests.filter(r => r.url.startsWith('https://api3-lf.pipix.com/bds/cell/')).length, 7);
  const notices = requests.filter(r => r.url.endsWith('/sendMessage'));
  assert.equal(notices.length, 2);
  assert.ok(notices.every(r => r.method === 'post' && !r.node && JSON.parse(r.body).text));
  assert.match(logs, /"successCount":8/);
  assert.match(logs, /TG ok/);
});

test('comment response uses custom routing and works without Telegram', async () => {
  const { requests } = await run({
    url: 'https://api5-lf.pipix.com/bds/cell/cell_comment/?cell_id=123&offset=0',
    body: { data: { cell_comments: comments.map(c => ({ comment_info: {
      ...c, item: { item_id_str: '123', cover: { url: 'https://example.org/i.jpg' } },
    } })) } }, server: 'https://ppx.leos.cyou.example.org', tg: false,
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].node, undefined);
});

test('distinguish Telegram rate limits from successful uploads', async () => {
  const { logs, requests } = await run({ respond: o => o.url.endsWith('/sendMessage') &&
    { status: 429, body: { ok: false, error_code: 429, parameters: { retry_after: 7 } } } });
  assert.match(logs, /"successCount":1/);
  assert.equal(requests.filter(r => r.url.endsWith('/sendMessage')).length, 1);
  assert.match(logs, /TG failed status=429 code=429 retry_after=7/);
});

test('stop dequeuing after the collection budget, still report via Telegram', async () => {
  const { logs, requests } = await run({ body: feed(20), respond: o =>
    !o.url.endsWith('/sendMessage') && { ms: 5000 } });
  assert.match(logs, /deadline skipped=/);
  assert.ok(requests.every(r => r.timeout > 0 && r.timeout <= 5000));
  assert.match(logs, /TG ok/);
});

test('HTTP failure is retried, without repeating successful uploads', async () => {
  let attempts = 0;
  const { logs } = await run({ respond: o => o.url.endsWith('/collect') &&
    ++attempts === 1 && { status: 503 } });
  assert.equal(attempts, 2);
  assert.match(logs, /"successCount":1/);
});
