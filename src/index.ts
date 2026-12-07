/**
 * @oserp/osmail-connect: the official Node.js library for OS Mail Connect.
 *
 *   const osmail = new OSMail(process.env.OSMAIL_SECRET_KEY!);
 *   const session = await osmail.sessions.create({ returnUrl: 'https://app.example.com/email/done', reference: user.id });
 *   // send the customer to session.url
 *
 *   const event = webhooks.verify(rawBody, req.headers['osmail-signature'], process.env.OSMAIL_WEBHOOK_SECRET!);
 *
 * No dependencies. Node 18 or newer (global fetch and Web Crypto-free HMAC from node:crypto).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

export const VERSION = '0.1.0';
export const DEFAULT_BASE_URL = 'https://mail.oserp.in/api/v1';
/** A signature older than this (seconds) is refused, so a captured delivery cannot be replayed later. */
export const DEFAULT_TOLERANCE_SECONDS = 300;

const KEY_RE = /^osp_(test_)?[0-9a-f-]{36}\.[A-Za-z0-9_-]{43,}$/;

export type EventType = 'customer.created' | 'customer.domain_active' | 'customer.paid' | 'customer.trial_ended' | 'test.ping';
export const EVENT_TYPES: readonly EventType[] = ['customer.created', 'customer.domain_active', 'customer.paid', 'customer.trial_ended', 'test.ping'];

export type CustomerRef = { id: string; reference: string | null };
export type OSMailEvent = {
  id: string;
  type: EventType;
  /** false for events from test mode (a test key, or `osmail trigger`). */
  livemode: boolean;
  /** Unix seconds. */
  created: number;
  data: { customer?: CustomerRef; [key: string]: unknown };
};

export type SessionCreateParams = {
  /** Where the customer comes back to. Its origin must be registered under Developers > Return addresses. */
  returnUrl: string;
  /** Your own id for this customer (for example your user id). Echoed in webhooks and the customers API. */
  reference?: string;
  /** A plan code to preselect, such as BUSINESS. */
  plan?: string;
  /** Prefill the form. A given email cannot be changed by the customer. */
  customer?: { email?: string; name?: string; company?: string };
};
export type ConnectSession = {
  id: string;
  /** Send the customer here. Valid once, for 24 hours. Only returned by create. */
  url?: string;
  status: 'OPEN' | 'COMPLETED' | 'EXPIRED';
  livemode: boolean;
  reference?: string | null;
  /** Set once the customer finished: the id to use with customers.retrieve. */
  customerId?: string | null;
  expiresAt: string;
  completedAt?: string | null;
};
export type Customer = {
  id: string;
  reference: string | null;
  name: string;
  status: string;
  plan: string | null;
  billingStatus: string;
  trialEndsAt: string | null;
  paidUntil: string | null;
  mailboxes: { used: number; max: number };
  domains: Array<{ name: string; status: string }>;
  createdAt: string;
};

/** Every refusal from the API: a stable `code`, a sentence, and what to do about it. */
export class OSMailError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fix: string | null;
  readonly details: unknown;
  constructor(status: number, code: string, message: string, fix: string | null = null, details: unknown = null) {
    super(message);
    this.name = 'OSMailError';
    this.status = status;
    this.code = code;
    this.fix = fix;
    this.details = details;
  }
}

export type ClientOptions = {
  /** Defaults to OS Mail's production API. For the local sandbox: http://localhost:4101/api/v1 */
  baseUrl?: string;
  /** Milliseconds per request. Default 20 000. */
  timeoutMs?: number;
  /** Swap in your own fetch (tests, proxies). */
  fetch?: typeof fetch;
};

export class OSMail {
  /** false for a test key (osp_test_…): sessions make practice customers, nobody is billed. */
  readonly livemode: boolean;
  readonly baseUrl: string;
  readonly #key: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;

  constructor(secretKey: string, options: ClientOptions = {}) {
    const key = (secretKey ?? '').trim();
    if (!KEY_RE.test(key)) {
      throw new TypeError('OSMail: that is not a partner secret key. It starts with osp_ (live) or osp_test_ (test); create one under Developers in the partner dashboard.');
    }
    this.#key = key;
    this.livemode = !key.startsWith('osp_test_');
    this.baseUrl = safeBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
    this.#timeoutMs = options.timeoutMs ?? 20_000;
    this.#fetch = options.fetch ?? globalThis.fetch;
    if (typeof this.#fetch !== 'function') throw new TypeError('OSMail: no fetch available. Use Node 18 or newer, or pass options.fetch.');
  }

  readonly sessions = {
    /** Start a Connect session for one customer. Call from your server, never from a browser. */
    create: (params: SessionCreateParams) => this.request<ConnectSession>('POST', '/connect/sessions', params),
    retrieve: (id: string) => this.request<ConnectSession>('GET', `/connect/sessions/${encodeURIComponent(id)}`),
  };

  readonly customers = {
    list: (params: { reference?: string } = {}) => this.request<Customer[]>('GET', `/connect/customers${query({ reference: params.reference })}`),
    retrieve: (id: string) => this.request<Customer>('GET', `/connect/customers/${encodeURIComponent(id)}`),
  };

  readonly events = {
    /** Events for this key's mode, oldest first. With no `after`, the most recent page. */
    list: (params: { after?: string; limit?: number } = {}) => this.request<OSMailEvent[]>('GET', `/connect/events${query({ after: params.after, limit: params.limit })}`),
    /** Test keys only: send a sample event to your webhook now. */
    trigger: (type: EventType, params: { reference?: string } = {}) => this.request<OSMailEvent>('POST', '/connect/test/events', { type, ...params }),
  };

  /** The raw call, for endpoints this version does not wrap yet. */
  async request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const attempts = method === 'GET' ? 3 : 1;
    for (let attempt = 1; ; attempt++) {
      let res: Response;
      try {
        res = await this.#fetch(this.baseUrl + path, {
          method,
          headers: {
            Authorization: `Bearer ${this.#key}`,
            Accept: 'application/json',
            'User-Agent': `osmail-connect-node/${VERSION}`,
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          // The API never redirects; refusing keeps the key from being replayed to another address.
          redirect: 'error',
          signal: AbortSignal.timeout(this.#timeoutMs),
        });
      } catch (e) {
        // Reads are safe to repeat; a POST is never retried, so a session is never created twice.
        if (attempt < attempts) {
          await sleep(250 * 2 ** attempt);
          continue;
        }
        throw new OSMailError(0, 'NETWORK', `Could not reach OS Mail at ${this.baseUrl}: ${e instanceof Error ? e.message : String(e)}`, 'Check the address and your connection, then try again.');
      }
      if (res.status >= 500 && attempt < attempts) {
        await sleep(250 * 2 ** attempt);
        continue;
      }
      const json = (await res.json().catch(() => null)) as { success?: boolean; data?: T; error?: { code?: string; message?: string; fix?: string | null; details?: unknown }; message?: string } | null;
      if (res.ok && json && json.success !== false) return json.data as T;
      const err = json?.error;
      throw new OSMailError(res.status, err?.code ?? `HTTP_${res.status}`, err?.message ?? json?.message ?? `OS Mail answered ${res.status}.`, err?.fix ?? null, err?.details ?? null);
    }
  }
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The secret key goes in every request, so the API address must be https.
 * Plain http is accepted only on this computer (the local sandbox).
 */
export function safeBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError(`OSMail: the API address "${value}" is not a URL.`);
  }
  if (url.username || url.password) throw new TypeError('OSMail: the API address must not contain a user name or password.');
  const local = LOCAL_HOSTS.has(url.hostname) || url.hostname.endsWith('.localhost');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new TypeError(`OSMail: the API address must use https (plain http is allowed only for localhost), so your secret key is never sent unencrypted. Got ${url.origin}.`);
  }
  if (url.search || url.hash) throw new TypeError('OSMail: the API address must not have a query or fragment.');
  return url.href.replace(/\/+$/, '');
}

function query(params: Record<string, string | number | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : '';
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── Webhooks ──────────────────────────────────────────────────────────

export class WebhookSignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebhookSignatureError';
  }
}

/** `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`, as OS Mail sends in OSMail-Signature. */
function signature(secret: string, body: string, t: number): string {
  return createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
}

export const webhooks = {
  /**
   * Check an OSMail-Signature header and return the event. Pass the raw request
   * body exactly as received (a string or Buffer), not re-serialised JSON.
   * Throws WebhookSignatureError when the signature is wrong, missing or too old.
   */
  verify(rawBody: string | Uint8Array, header: string | string[] | undefined | null, secret: string, options: { toleranceSeconds?: number; now?: number } = {}): OSMailEvent {
    if (!secret) throw new WebhookSignatureError('No webhook signing secret given.');
    if (typeof rawBody !== 'string' && !(rawBody instanceof Uint8Array)) {
      throw new WebhookSignatureError('Pass the raw request body (a string or Buffer), not parsed JSON. With Express: express.raw({ type: "application/json" }).');
    }
    const body = typeof rawBody === 'string' ? rawBody : Buffer.from(rawBody).toString('utf8');
    const value = Array.isArray(header) ? header[0] : header;
    if (!value) throw new WebhookSignatureError('No OSMail-Signature header.');
    if (value.length > 2048) throw new WebhookSignatureError('Malformed OSMail-Signature header.');
    let t = NaN;
    const v1: string[] = [];
    for (const part of value.split(',')) {
      const [k, v] = part.trim().split('=', 2);
      if (k === 't') t = Number(v);
      if (k === 'v1' && v) v1.push(v);
    }
    if (!Number.isInteger(t) || !v1.length) throw new WebhookSignatureError('Malformed OSMail-Signature header.');
    const now = options.now ?? Math.floor(Date.now() / 1000);
    if (Math.abs(now - t) > (options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS)) throw new WebhookSignatureError('Signature timestamp is too old or in the future.');
    const want = Buffer.from(signature(secret, body, t), 'hex');
    const ok = v1.some((s) => {
      const got = Buffer.from(s, 'hex');
      return got.length === want.length && timingSafeEqual(got, want);
    });
    if (!ok) throw new WebhookSignatureError('Signature does not match. Check the signing secret, and that you pass the raw body.');
    try {
      return JSON.parse(body) as OSMailEvent;
    } catch {
      throw new WebhookSignatureError('The body is not JSON.');
    }
  },

  /** Build a header value. For your own tests, and for `osmail listen`. */
  header(secret: string, rawBody: string, t = Math.floor(Date.now() / 1000)): string {
    return `t=${t},v1=${signature(secret, rawBody, t)}`;
  },
};
