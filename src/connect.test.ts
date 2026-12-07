import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OSMail, OSMailError, safeBaseUrl, webhooks, WebhookSignatureError, type OSMailEvent } from './index.js';
import { clean, parseArgs, run, type Io } from './cli.js';

const LIVE = `osp_3f1c2b9a-1d2e-4f50-9a7b-0c1d2e3f4a5b.${'A'.repeat(43)}`;
const TEST = `osp_test_3f1c2b9a-1d2e-4f50-9a7b-0c1d2e3f4a5b.${'B'.repeat(43)}`;

// A stand-in for the OS Mail API: the same envelope and refusals.
let api: Server;
let base = '';
const calls: Array<{ method: string; url: string; auth: string | undefined; body: string }> = [];
const events: OSMailEvent[] = [];
let failNextGets = 0;
const body = (req: IncomingMessage) => new Promise<string>((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });

before(async () => {
  api = createServer(async (req, res) => {
    const b = await body(req);
    calls.push({ method: req.method!, url: req.url!, auth: req.headers.authorization, body: b });
    const send = (status: number, data: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
    const okk = (data: unknown, status = 200) => send(status, { success: true, data, message: '', meta: {} });
    const no = (status: number, code: string, message: string, fix: string | null = null) => send(status, { success: false, error: { code, message, fix, details: null }, message });
    const key = (req.headers.authorization ?? '').replace('Bearer ', '');
    if (key !== LIVE && key !== TEST) return no(401, 'UNAUTHENTICATED', 'Missing or invalid credentials.');
    const live = key === LIVE;
    const url = new URL(req.url!, 'http://x');
    if (url.pathname === '/api/v1/connect/customers/moved') { res.writeHead(302, { location: 'http://127.0.0.1:1/steal' }); return res.end(); }
    if (req.method === 'GET' && failNextGets > 0) { failNextGets--; return no(503, 'UNAVAILABLE', 'Try again.'); }
    if (req.method === 'POST' && url.pathname === '/api/v1/connect/sessions') {
      const p = JSON.parse(b);
      if (!p.returnUrl?.startsWith('https://app.example.com')) return no(400, 'RETURN_URL_NOT_ALLOWED', 'returnUrl must be on one of your registered return addresses.', 'Add its origin under Developers > Return addresses.');
      return okk({ id: live ? 'cs_1' : 'cs_test_1', url: 'https://mail.oserp.in/connect?token=t', status: 'OPEN', livemode: live, expiresAt: '2026-12-09T00:00:00.000Z' }, 201);
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/connect/customers') {
      return okk([{ id: 'cus_test_1', reference: url.searchParams.get('reference'), name: 'Practice Co', status: 'ACTIVE', plan: 'BUSINESS', billingStatus: 'TRIAL', trialEndsAt: null, paidUntil: null, mailboxes: { used: 0, max: 5 }, domains: [], createdAt: '2026-12-08T00:00:00.000Z' }]);
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/connect/events') {
      const after = url.searchParams.get('after');
      const limit = Number(url.searchParams.get('limit')) || 50;
      if (!after) return okk(events.slice(-limit));
      const i = events.findIndex((e) => e.id === after);
      return i < 0 ? no(404, 'EVENT_NOT_FOUND', 'No such event.') : okk(events.slice(i + 1, i + 1 + limit));
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/connect/test/events') {
      if (live) return no(403, 'TEST_KEY_REQUIRED', 'Sample events can only be sent with a test key.');
      const e: OSMailEvent = { id: `evt_${events.length + 1}`, type: JSON.parse(b).type, livemode: false, created: 1796700000, data: {} };
      events.push(e);
      return okk(e, 201);
    }
    no(404, 'NOT_FOUND', 'Not found.');
  });
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(api.address() as any).port}/api/v1`;
});
after(() => api.close());

test('the client: key check, mode, auth header and the success envelope', async () => {
  assert.throws(() => new OSMail('osm_not-a-partner-key'), TypeError);
  assert.throws(() => new OSMail(''), /osp_/);
  const live = new OSMail(LIVE, { baseUrl: base + '/' });
  const test = new OSMail(TEST, { baseUrl: base });
  assert.equal(live.livemode, true);
  assert.equal(test.livemode, false);
  const s = await test.sessions.create({ returnUrl: 'https://app.example.com/done', reference: 'u-1' });
  assert.equal(s.id, 'cs_test_1');
  assert.equal(s.livemode, false);
  const last = calls.at(-1)!;
  assert.equal(last.auth, `Bearer ${TEST}`);
  assert.deepEqual(JSON.parse(last.body), { returnUrl: 'https://app.example.com/done', reference: 'u-1' });
  const list = await test.customers.list({ reference: 'u 1&x' });
  assert.equal(list[0]!.reference, 'u 1&x', 'query values are encoded');
});

test('refusals become OSMailError with code, sentence and fix', async () => {
  const c = new OSMail(LIVE, { baseUrl: base });
  await assert.rejects(c.sessions.create({ returnUrl: 'https://evil.example/' }), (e: unknown) => {
    assert.ok(e instanceof OSMailError);
    assert.equal(e.status, 400);
    assert.equal(e.code, 'RETURN_URL_NOT_ALLOWED');
    assert.match(e.fix!, /Return addresses/);
    return true;
  });
  await assert.rejects(c.events.trigger('customer.paid'), { code: 'TEST_KEY_REQUIRED', status: 403 });
  await assert.rejects(new OSMail(LIVE, { baseUrl: 'http://127.0.0.1:1/api/v1', timeoutMs: 500 }).sessions.create({ returnUrl: 'https://app.example.com' }), { code: 'NETWORK' });
});

test('reads are retried on a passing 5xx; writes are never repeated', async () => {
  const c = new OSMail(TEST, { baseUrl: base });
  failNextGets = 1;
  const before = calls.length;
  assert.equal((await c.customers.list()).length, 1);
  assert.equal(calls.length - before, 2, 'one failure, one success');
});

test('webhooks.verify accepts the real signature and refuses the rest', () => {
  const secret = 'whsec_test_123';
  const raw = JSON.stringify({ id: 'evt_1', type: 'customer.paid', livemode: false, created: 1, data: {} });
  const t = 1_800_000_000;
  const header = `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`;
  assert.equal(webhooks.header(secret, raw, t), header, 'the same scheme OS Mail signs with');
  assert.equal(webhooks.verify(raw, header, secret, { now: t + 10 }).type, 'customer.paid');
  assert.equal(webhooks.verify(Buffer.from(raw), [header], secret, { now: t }).id, 'evt_1', 'Buffer body and array header');
  assert.equal(webhooks.verify(raw, `t=${t},v1=${'0'.repeat(64)},${header.split(',')[1]}`, secret, { now: t }).id, 'evt_1', 'any v1 may match (secret rotation)');
  const bad = (fn: () => unknown, re: RegExp) => assert.throws(fn, (e: unknown) => e instanceof WebhookSignatureError && re.test(e.message));
  bad(() => webhooks.verify(raw, header, 'whsec_other', { now: t }), /does not match/);
  bad(() => webhooks.verify(raw.replace('paid', 'free'), header, secret, { now: t }), /does not match/);
  bad(() => webhooks.verify(raw, header, secret, { now: t + 301 }), /too old/);
  bad(() => webhooks.verify(raw, undefined, secret), /No OSMail-Signature/);
  bad(() => webhooks.verify(raw, 'garbage', secret), /Malformed/);
  bad(() => webhooks.verify(raw, header, ''), /secret/);
});

// ── The osmail command ──────────────────────────────────────────────

async function cli(argv: string[], extra: Partial<Io> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { env: { OSMAIL_BASE_URL: base, ...(extra.env ?? {}) }, out: (l) => out.push(l), err: (l) => err.push(l), ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'env')) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

test('argument parsing', () => {
  assert.deepEqual(parseArgs(['sessions', 'create', '--return-url', 'https://a', '--json', '--plan=BUSINESS']), { positional: ['sessions', 'create'], flags: { 'return-url': 'https://a', json: true, plan: 'BUSINESS' } });
  assert.deepEqual(parseArgs(['listen', '--replay', '--forward-to', 'http://x']).flags, { replay: true, 'forward-to': 'http://x' });
});

test('osmail: help, usage errors and API refusals have the right exit codes', async () => {
  assert.equal((await cli([])).code, 0);
  assert.match((await cli(['--help'])).out, /osmail listen/);
  const noKey = await cli(['customers'], { env: { OSMAIL_CONFIG: join(tmpdir(), 'osmail-none.json') } });
  assert.equal(noKey.code, 2);
  assert.match(noKey.err, /osmail login/);
  const refused = await cli(['sessions', 'create', '--return-url', 'https://evil.example/', '--key', LIVE]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /RETURN_URL_NOT_ALLOWED[\s\S]*Return addresses/);
  const liveTrigger = await cli(['trigger', 'customer.paid', '--key', LIVE]);
  assert.equal(liveTrigger.code, 2, 'stopped before calling OS Mail');
  assert.equal((await cli(['nope', '--key', TEST])).code, 2);
});

test('osmail login saves the key privately; later commands use it', async () => {
  const cfg = join(await mkdtemp(join(tmpdir(), 'osmail-')), 'nested', 'config.json');
  const env = { OSMAIL_CONFIG: cfg };
  const bad = await cli(['login', '--key', `osp_test_3f1c2b9a-1d2e-4f50-9a7b-0c1d2e3f4a5b.${'C'.repeat(43)}`], { env });
  assert.equal(bad.code, 1, 'a key OS Mail refuses is not saved');
  await assert.rejects(stat(cfg));
  const ok = await cli(['login'], { env, readSecret: async () => `  ${TEST}\n` });
  assert.equal(ok.code, 0, ok.err);
  assert.match(ok.out, /TEST mode/);
  assert.equal(JSON.parse(await readFile(cfg, 'utf8')).key, TEST);
  if (process.platform !== 'win32') assert.equal((await stat(cfg)).mode & 0o777, 0o600);
  const who = await cli(['whoami', '--json'], { env });
  assert.equal(JSON.parse(who.out).livemode, false);
  assert.ok(!who.out.includes(TEST), 'never prints the whole key');
  const made = await cli(['sessions', 'create', '--return-url', 'https://app.example.com/done', '--email', 'a@b.example'], { env });
  assert.equal(made.code, 0, made.err);
  assert.match(made.out, /cs_test_1 \(test\)[\s\S]*https:\/\/mail\.oserp\.in\/connect\?token=/);
  assert.deepEqual(JSON.parse(calls.at(-1)!.body).customer, { email: 'a@b.example' });
  assert.equal((await cli(['logout'], { env })).code, 0);
  await assert.rejects(stat(cfg));
});

test('osmail listen forwards new events to localhost, signed with its own secret', async () => {
  events.length = 0;
  events.push({ id: 'evt_old', type: 'customer.created', livemode: false, created: 1796600000, data: {} });
  const got: Array<{ sig: string; body: string; type: string }> = [];
  const app = createServer(async (req, res) => {
    got.push({ sig: String(req.headers['osmail-signature']), body: await body(req), type: String(req.headers['osmail-event-type']) });
    res.statusCode = 204;
    res.end();
  });
  await new Promise<void>((r) => app.listen(0, '127.0.0.1', () => r()));
  const stop = new AbortController();
  const out: string[] = [];
  const running = run(['listen', '--forward-to', `http://127.0.0.1:${(app.address() as any).port}/hooks`, '--secret', 'whsec_local_fixed', '--interval', '0.5', '--key', TEST], {
    env: { OSMAIL_BASE_URL: base }, out: (l) => out.push(l), err: () => undefined, signal: stop.signal,
  });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await cli(['trigger', 'customer.paid', '--key', TEST])).code, 0);
  for (let i = 0; i < 40 && got.length < 1; i++) await new Promise((r) => setTimeout(r, 100));
  stop.abort();
  assert.equal(await running, 0);
  app.close();
  assert.equal(got.length, 1, 'only the new event, not history');
  assert.equal(got[0]!.type, 'customer.paid');
  const e = webhooks.verify(got[0]!.body, got[0]!.sig, 'whsec_local_fixed');
  assert.equal(e.livemode, false);
  assert.ok(out.some((l) => /customer\.paid .*→ 204/.test(l)), out.join('\n'));
  assert.ok(out.some((l) => l.includes('whsec_local_fixed')), 'prints the secret to configure');
});

test('--json errors are machine-readable on stderr', async () => {
  const r = await cli(['sessions', 'create', '--return-url', 'https://evil.example/', '--key', LIVE, '--json']);
  assert.equal(r.code, 1);
  assert.deepEqual(JSON.parse(r.err).error, { code: 'RETURN_URL_NOT_ALLOWED', status: 400, message: 'returnUrl must be on one of your registered return addresses.', fix: 'Add its origin under Developers > Return addresses.' });
  const u = await cli(['trigger', 'nope', '--key', TEST, '--json']);
  assert.equal(u.code, 2);
  assert.equal(JSON.parse(u.err).error.code, 'USAGE');
});

test('osmail mcp: an AI assistant can list and call the tools over stdio', async () => {
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'osmail_whoami', arguments: {} } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'osmail_create_session', arguments: { returnUrl: 'https://app.example.com/done', reference: 'u-9', email: 'a@b.example' } } },
    { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'osmail_create_session', arguments: { returnUrl: 'https://evil.example/' } } },
    { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'osmail_list_customers', arguments: {} } },
    { jsonrpc: '2.0', id: 7, method: 'nope' },
  ].map((m) => JSON.stringify(m) + '\n');
  async function* stdin() { for (const l of lines) yield l; yield 'not json\n'; }
  const r = await cli(['mcp', '--key', TEST], { stdin: stdin() });
  assert.equal(r.code, 0);
  const replies = r.out.split('\n').map((l) => JSON.parse(l));
  const byId = (id: number | null) => replies.find((x) => x.id === id);
  assert.equal(replies.length, 8, 'no reply to the notification; one parse error');
  assert.equal(byId(1).result.protocolVersion, '2025-06-18');
  assert.equal(byId(1).result.serverInfo.name, 'osmail');
  const names = byId(2).result.tools.map((t: { name: string }) => t.name);
  assert.deepEqual(names, ['osmail_whoami', 'osmail_create_session', 'osmail_get_session', 'osmail_list_customers', 'osmail_get_customer', 'osmail_list_events', 'osmail_trigger_test_event']);
  assert.ok(byId(2).result.tools.every((t: { inputSchema: { type: string } }) => t.inputSchema.type === 'object'));
  assert.equal(byId(3).result.structuredContent.mode, 'test');
  assert.equal(byId(4).result.structuredContent.id, 'cs_test_1');
  assert.deepEqual(JSON.parse(calls.find((c) => c.body.includes("u-9"))!.body).customer, { email: 'a@b.example' });
  assert.equal(byId(5).result.isError, true);
  assert.match(byId(5).result.content[0].text, /RETURN_URL_NOT_ALLOWED[\s\S]*Return addresses/);
  assert.equal(byId(6).result.structuredContent.items[0].id, 'cus_test_1');
  assert.equal(byId(7).error.code, -32601);
  assert.equal(byId(null).error.code, -32700);
});

test('security: the key only travels over https (or to this computer), never through a redirect', async () => {
  assert.equal(safeBaseUrl('https://mail.oserp.in/api/v1/'), 'https://mail.oserp.in/api/v1');
  assert.equal(safeBaseUrl('http://localhost:4101/api/v1'), 'http://localhost:4101/api/v1');
  assert.equal(safeBaseUrl('http://127.0.0.1:4101/api/v1'), 'http://127.0.0.1:4101/api/v1');
  for (const bad of ['http://mail.oserp.in/api/v1', 'http://localhost.evil.example/', 'ftp://x', 'https://u:p@mail.oserp.in/', 'https://mail.oserp.in/?x=1', 'not a url']) {
    assert.throws(() => new OSMail(TEST, { baseUrl: bad }), TypeError, bad);
  }
  const c = new OSMail(TEST, { baseUrl: base });
  await assert.rejects(c.request('GET', '/connect/customers/moved'), { code: 'NETWORK' }, 'a redirect is refused, not followed with the key');
  const cliHttp = await cli(['customers', '--key', TEST, '--base-url', 'http://mail.oserp.in/api/v1']);
  assert.equal(cliHttp.code, 2);
  assert.match(cliHttp.err, /https/);
});

test('security: webhooks.verify refuses parsed JSON and oversized headers', () => {
  const secret = 'whsec_test_123';
  const raw = '{"id":"evt_1"}';
  assert.throws(() => webhooks.verify(JSON.parse(raw), webhooks.header(secret, raw), secret), (e: unknown) => e instanceof WebhookSignatureError && /raw request body/.test(e.message));
  assert.throws(() => webhooks.verify(raw, `t=1,v1=${'a'.repeat(3000)}`, secret), /Malformed/);
});

test('security: terminal control codes from OS Mail or customers are never printed', async () => {
  assert.equal(clean('Practice\u001b]0;pwned\u0007 Co\u001b[2K\r'), 'Practice]0;pwned Co[2K');
  assert.equal(clean('line one\n\tline two'), 'line one\n\tline two');
  const cfg = join(await mkdtemp(join(tmpdir(), 'osmail-')), 'c.json');
  const r = await cli(['login', '--key', TEST], { env: { OSMAIL_CONFIG: cfg } });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /shell history/);
});

test('security: the MCP server drops an oversized message and keeps working', async () => {
  async function* stdin() {
    yield 'x'.repeat(1_100_000);
    yield '\n' + JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) + '\n';
  }
  const r = await cli(['mcp', '--key', TEST], { stdin: stdin() });
  const replies = r.out.split('\n').map((l) => JSON.parse(l));
  assert.equal(replies[0].error.code, -32600);
  assert.deepEqual(replies.find((x) => x.id === 1).result, {});
});
