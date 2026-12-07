/**
 * The `osmail` command. Everything a partner needs while building against OS Mail Connect:
 *
 *   osmail login                         save a secret key (test keys recommended while developing)
 *   osmail sessions create --return-url  start a Connect session and print its link
 *   osmail customers                     list the customers you referred
 *   osmail listen --forward-to URL       forward webhooks to your laptop, signed with a local secret
 *   osmail trigger customer.paid         send a sample event (test keys)
 *   osmail mcp                           serve these as tools to an AI assistant (MCP over stdio)
 *
 * `run` takes its environment as arguments so it can be tested without a terminal.
 */
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { serveMcp } from './mcp.js';
import { DEFAULT_BASE_URL, EVENT_TYPES, OSMail, OSMailError, VERSION, webhooks, type EventType, type OSMailEvent } from './index.js';

export type Io = {
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Read the key for `login` when not given as a flag. */
  readSecret?: (prompt: string) => Promise<string>;
  fetch?: typeof fetch;
  /** Input for `osmail mcp` (stdin). */
  stdin?: AsyncIterable<string | Buffer>;
  /** Stops `listen`. */
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
};

type Flags = Record<string, string | true>;
const BOOLEAN = new Set(['json', 'replay', 'help', 'version']);

export function parseArgs(argv: string[]): { positional: string[]; flags: Flags } {
  const positional: string[] = [];
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '-h') flags.help = true;
    else if (a === '-v') flags.version = true;
    else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = (eq > 0 ? a.slice(2, eq) : a.slice(2)).trim();
      if (eq > 0) flags[name] = a.slice(eq + 1);
      else if (BOOLEAN.has(name) || i + 1 >= argv.length || argv[i + 1]!.startsWith('--')) flags[name] = true;
      else flags[name] = argv[++i]!;
    } else positional.push(a);
  }
  return { positional, flags };
}

const HELP = `osmail ${VERSION}: build with OS Mail Connect from your terminal.

Usage
  osmail login [--key osp_test_…] [--base-url URL]   Save a secret key (asks for it if not given)
  osmail logout                                      Forget the saved key
  osmail whoami                                      Which key and mode are in use
  osmail sessions create --return-url URL [--reference ID] [--plan CODE]
                         [--email E] [--name N] [--company C]
  osmail sessions get <cs_…>
  osmail customers [--reference ID]
  osmail customers get <id>
  osmail events [--limit N]                          Recent events for this key's mode
  osmail listen [--forward-to URL] [--events a,b] [--secret whsec_…] [--replay]
  osmail trigger <event> [--reference ID]            Test keys only. Events:
                                                     ${EVENT_TYPES.join(', ')}
  osmail mcp                                         Serve OS Mail Connect to an AI assistant
                                                     (Model Context Protocol over stdio)

Options
  --key KEY        Use this key (otherwise OSMAIL_SECRET_KEY, then the saved key)
  --base-url URL   API address (otherwise OSMAIL_BASE_URL, then ${DEFAULT_BASE_URL})
  --json           Print JSON (errors too, on stderr)
  -h, --help       This help
  -v, --version    Version

Keys starting osp_test_ work in test mode: sessions create practice customers, nobody is
emailed or billed, and events say "livemode": false.
Exit codes: 0 done, 1 refused by OS Mail, 2 wrong usage. Docs: https://mail.oserp.in/docs/index.html`;

function configPath(env: Io['env'], platform: NodeJS.Platform): string {
  if (env.OSMAIL_CONFIG) return env.OSMAIL_CONFIG;
  const base = platform === 'win32' ? env.APPDATA ?? join(homedir(), 'AppData', 'Roaming') : env.XDG_CONFIG_HOME ?? join(homedir(), '.config');
  return join(base, 'osmail', 'config.json');
}

async function readConfig(path: string): Promise<{ key?: string; baseUrl?: string }> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as { key?: string; baseUrl?: string };
  } catch {
    return {};
  }
}

class UsageError extends Error {}
const need = (flags: Flags, name: string, what: string): string => {
  const v = flags[name];
  if (typeof v !== 'string' || !v) throw new UsageError(`Give ${what} with --${name}.`);
  return v;
};
const opt = (flags: Flags, name: string): string | undefined => (typeof flags[name] === 'string' ? (flags[name] as string) : undefined);
const hint = (key: string) => `${key.slice(0, key.startsWith('osp_test_') ? 17 : 12)}…`;
const mode = (c: OSMail) => (c.livemode ? 'LIVE' : 'TEST');
// C0 and C1 control characters except tab and newline (ESC sequences, bell, backspace, carriage return).
// eslint-disable-next-line no-control-regex
export const clean = (s: string) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');

/** Run one command. Returns the exit code: 0 done, 1 refused or failed, 2 wrong usage. */
export async function run(argv: string[], given: Io): Promise<number> {
  // Names and other fields come from OS Mail and from customers: strip terminal control
  // codes so nothing printed can move the cursor, rewrite earlier lines or change the title.
  const io: Io = { ...given, out: (l) => given.out(clean(l)), err: (l) => given.err(clean(l)) };
  const { positional, flags } = parseArgs(argv);
  const platform = io.platform ?? process.platform;
  const json = flags.json === true;
  const print = (human: string, data: unknown) => io.out(json ? JSON.stringify(data, null, 2) : human);
  const [cmd, sub, arg] = positional;

  if (flags.version) return io.out(VERSION), 0;
  if (flags.help || !cmd || cmd === 'help') return io.out(HELP), 0;

  const cfgPath = configPath(io.env, platform);
  const cfg = await readConfig(cfgPath);
  const baseUrl = opt(flags, 'base-url') ?? io.env.OSMAIL_BASE_URL ?? cfg.baseUrl ?? DEFAULT_BASE_URL;
  const client = (key: string | undefined) => {
    if (!key) throw new UsageError('No secret key. Run "osmail login", or set OSMAIL_SECRET_KEY.');
    return new OSMail(key, { baseUrl, ...(io.fetch ? { fetch: io.fetch } : {}) });
  };
  const keyFromEnv = () => opt(flags, 'key') ?? io.env.OSMAIL_SECRET_KEY ?? cfg.key;

  try {
    switch (cmd) {
      case 'login': {
        let key = opt(flags, 'key');
        if (!key) {
          if (!io.readSecret) throw new UsageError('Give the key with --key.');
          key = (await io.readSecret('Secret key (osp_test_… or osp_…): ')).trim();
        }
        const c = client(key);
        await c.events.list({ limit: 1 }); // proves the key and the address before saving
        await mkdir(dirname(cfgPath), { recursive: true });
        await writeFile(cfgPath, JSON.stringify({ key, ...(baseUrl !== DEFAULT_BASE_URL ? { baseUrl } : {}) }, null, 2) + '\n', { mode: 0o600 });
        await chmod(cfgPath, 0o600).catch(() => undefined);
        print(`Signed in with ${hint(key)} (${mode(c)} mode) at ${baseUrl}.\nSaved to ${cfgPath}. Anyone who can read that file can use the key.`, { saved: cfgPath, livemode: c.livemode, baseUrl });
        if (c.livemode) io.err('Note: this is a live key. While developing, a test key (osp_test_…) is safer: nothing real is created.');
        if (opt(flags, 'key')) io.err('Note: a key typed on the command line can stay in your shell history. Next time run "osmail login" without --key, and it asks for the key without showing it.');
        return 0;
      }
      case 'logout':
        await rm(cfgPath, { force: true });
        print(`Removed ${cfgPath}.`, { removed: cfgPath });
        return 0;
      case 'whoami': {
        const key = keyFromEnv();
        const c = client(key);
        await c.events.list({ limit: 1 });
        const source = opt(flags, 'key') ? '--key' : io.env.OSMAIL_SECRET_KEY ? 'OSMAIL_SECRET_KEY' : cfgPath;
        print(`${hint(key!)} · ${mode(c)} mode · ${c.baseUrl} · from ${source}`, { key: hint(key!), livemode: c.livemode, baseUrl: c.baseUrl, source });
        return 0;
      }
      case 'sessions': {
        const c = client(keyFromEnv());
        if (sub === 'create') {
          const customer = { email: opt(flags, 'email'), name: opt(flags, 'name'), company: opt(flags, 'company') };
          const s = await c.sessions.create({
            returnUrl: need(flags, 'return-url', 'the address customers come back to'),
            ...(opt(flags, 'reference') ? { reference: opt(flags, 'reference')! } : {}),
            ...(opt(flags, 'plan') ? { plan: opt(flags, 'plan')! } : {}),
            ...(Object.values(customer).some(Boolean) ? { customer: Object.fromEntries(Object.entries(customer).filter(([, v]) => v)) } : {}),
          });
          print(`${s.id} (${s.livemode ? 'live' : 'test'}) · open until ${s.expiresAt}\n${s.url}`, s);
          return 0;
        }
        if (sub === 'get' && arg) {
          const s = await c.sessions.retrieve(arg);
          print(`${s.id} · ${s.status}${s.customerId ? ` · customer ${s.customerId}` : ''}${s.reference ? ` · reference ${s.reference}` : ''}`, s);
          return 0;
        }
        throw new UsageError('Use "osmail sessions create --return-url URL" or "osmail sessions get <id>".');
      }
      case 'customers': {
        const c = client(keyFromEnv());
        if (sub === 'get' && arg) {
          const x = await c.customers.retrieve(arg);
          print(`${x.name} · ${x.id}\n  status ${x.status} · billing ${x.billingStatus} · plan ${x.plan ?? '-'}\n  mailboxes ${x.mailboxes.used}/${x.mailboxes.max} · domains ${x.domains.map((d) => `${d.name} (${d.status})`).join(', ') || 'none'}`, x);
          return 0;
        }
        if (sub && sub !== 'list') throw new UsageError('Use "osmail customers" or "osmail customers get <id>".');
        const list = await c.customers.list({ ...(opt(flags, 'reference') ? { reference: opt(flags, 'reference')! } : {}) });
        print(list.length ? list.map((x) => `${x.id}  ${x.billingStatus.padEnd(8)} ${x.reference ?? '-'}  ${x.name}`).join('\n') : `No customers yet (${mode(c)} mode).`, list);
        return 0;
      }
      case 'events': {
        const c = client(keyFromEnv());
        const list = await c.events.list({ limit: Number(opt(flags, 'limit')) || 20 });
        print(list.length ? list.map(line).join('\n') : `No events yet (${mode(c)} mode).`, list);
        return 0;
      }
      case 'trigger': {
        const c = client(keyFromEnv());
        if (!sub || !(EVENT_TYPES as readonly string[]).includes(sub)) throw new UsageError(`Name an event: ${EVENT_TYPES.join(', ')}.`);
        if (c.livemode) throw new UsageError('trigger needs a test key (osp_test_…). Live keys never send sample events.');
        const e = await c.events.trigger(sub as EventType, { ...(opt(flags, 'reference') ? { reference: opt(flags, 'reference')! } : {}) });
        print(`Sent ${e.type} ${e.id}. It goes to your webhook, and to "osmail listen".`, e);
        return 0;
      }
      case 'mcp': {
        if (!io.stdin) throw new UsageError('osmail mcp needs standard input.');
        await serveMcp(client(keyFromEnv()), io.stdin, io.out);
        return 0;
      }
      case 'listen':
        return await listen(client(keyFromEnv()), flags, io);
      default:
        throw new UsageError(`Unknown command "${cmd}". Run "osmail help".`);
    }
  } catch (e) {
    if (e instanceof UsageError || e instanceof TypeError) {
      io.err(json ? JSON.stringify({ error: { code: 'USAGE', message: e.message } }) : e.message);
      return 2;
    }
    if (e instanceof OSMailError) {
      io.err(json ? JSON.stringify({ error: { code: e.code, status: e.status, message: e.message, fix: e.fix } }) : `${e.code}: ${e.message}${e.fix ? `\n${e.fix}` : ''}`);
      return 1;
    }
    throw e;
  }
}

const line = (e: OSMailEvent) => `${new Date(e.created * 1000).toISOString()}  ${e.type.padEnd(22)} ${e.id}${e.livemode ? '' : '  [test]'}`;

/**
 * Poll this key's event feed and forward each new event to a local URL,
 * signed with a local secret, exactly as OS Mail signs real deliveries.
 */
async function listen(c: OSMail, flags: Flags, io: Io): Promise<number> {
  const forwardTo = opt(flags, 'forward-to');
  if (forwardTo && !/^https?:\/\//.test(forwardTo)) throw new UsageError('--forward-to must be an http(s) address, like http://localhost:3000/webhooks/osmail.');
  const only = opt(flags, 'events')?.split(',').map((s) => s.trim()).filter(Boolean);
  const secret = opt(flags, 'secret') ?? `whsec_local_${randomBytes(24).toString('base64url')}`;
  const intervalMs = Math.max(500, (Number(opt(flags, 'interval')) || 2) * 1000);
  const doFetch = io.fetch ?? globalThis.fetch;
  const signal = io.signal;

  io.out(`Listening for ${mode(c)} events at ${c.baseUrl}${forwardTo ? `, forwarding to ${forwardTo}` : ''}. Ctrl+C to stop.`);
  if (forwardTo) io.out(`Webhook signing secret for this session: ${secret}\n(set it as your OSMAIL_WEBHOOK_SECRET while testing)`);

  // Start from now, unless --replay: then the most recent page is forwarded too. With no events
  // at all yet, the cursor stays empty and the first page that appears is all new.
  let cursor: string | undefined;
  if (flags.replay !== true) cursor = (await c.events.list({ limit: 1 })).at(-1)?.id;
  let failures = 0;
  while (!signal?.aborted) {
    let batch: OSMailEvent[] = [];
    try {
      batch = await c.events.list({ ...(cursor ? { after: cursor } : {}), limit: 100 });
      failures = 0;
    } catch (e) {
      if (e instanceof OSMailError && (e.status === 401 || e.status === 403)) throw e;
      failures++;
      io.err(`Could not read events (${e instanceof Error ? e.message : String(e)}); retrying.`);
    }
    for (const e of batch) {
      cursor = e.id;
      if (only && !only.includes(e.type)) continue;
      if (!forwardTo) {
        io.out(line(e));
        continue;
      }
      const body = JSON.stringify(e);
      try {
        const res = await doFetch(forwardTo, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': `osmail-cli/${VERSION}`, 'OSMail-Event-Id': e.id, 'OSMail-Event-Type': e.type, 'OSMail-Signature': webhooks.header(secret, body) },
          body,
          signal: AbortSignal.timeout(10_000),
        });
        await res.arrayBuffer().catch(() => undefined);
        io.out(`${line(e)}  → ${res.status}`);
      } catch (err) {
        io.out(`${line(e)}  → failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    await wait(failures ? Math.min(intervalMs * 2 ** failures, 30_000) : intervalMs, signal);
  }
  io.out('Stopped.');
  return 0;
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Ask for a secret without echoing it. Piped input is read as one line. */
export function readSecretFromTerminal(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    let muted = false;
    const output = new Writable({
      write(chunk, _enc, cb) {
        if (!muted) process.stdout.write(chunk);
        cb();
      },
    });
    const rl = createInterface({ input: process.stdin, output, terminal: Boolean(process.stdin.isTTY) });
    rl.question(prompt, (answer) => {
      rl.close();
      if (process.stdin.isTTY) process.stdout.write('\n');
      resolve(answer);
    });
    muted = true;
  });
}
