/*
 * Client side of the temporary PHP DB bridge: file generation, request signing, HTTP calls.
 *
 * Request = POST <publicUrl>/<name>.php with
 *   X-Navette-Action, X-Navette-Timestamp (server clock, unix s), X-Navette-Nonce (128-bit hex),
 *   X-Navette-Final (1 = delete yourself after this response), X-Navette-Encoding (body: gzip|identity),
 *   X-Navette-Signature = hex HMAC-SHA256(secret, "navette-bridge-v1\n<name>\n<action>\n<ts>\n<nonce>\n<final>\n<encoding>\n<sha256 hex of body>")
 * Nothing secret travels in the URL. Responses carry `X-Navette-Bridge` so a non-bridge answer (PHP not
 * executed, WAF page, redirect) is recognised.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { NavetteError } from '../../errors.js';
import { BRIDGE_PROTOCOL_VERSION, BRIDGE_SIGNATURE_PREFIX, renderBridgePhp } from './bridge-php.js';

export const BRIDGE_TTL_SECONDS = 15 * 60;

/** Largest clock offset taken from an unauthenticated source (Date header, a STALE answer's time). */
export const MAX_CLOCK_SKEW_SECONDS = 3600;

const NAME_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** 32 random chars from a 32-symbol alphabet (160 bits, no modulo bias). */
export function randomBridgeName(): string {
  return [...randomBytes(32)].map((b) => NAME_ALPHABET[b & 31]).join('');
}

export interface BridgeFile {
  /** 32-char random name (without `.php`). */
  name: string;
  /** `<name>.php`, uploaded into the WordPress root. */
  fileName: string;
  /** Per-bridge HMAC key (64 hex chars). Register it as a job secret. */
  secret: string;
  /** Unix seconds (server clock) after which the bridge refuses requests and deletes itself. */
  expires: number;
  source: string;
}

export function generateBridge(opts: { serverNow: number; ttlSeconds?: number; now?: Date }): BridgeFile {
  const name = randomBridgeName();
  const secret = randomBytes(32).toString('hex');
  const expires = Math.floor(opts.serverNow) + (opts.ttlSeconds ?? BRIDGE_TTL_SECONDS);
  return {
    name,
    fileName: `${name}.php`,
    secret,
    expires,
    source: renderBridgePhp({ name, secret, expires, generatedAt: opts.now ?? new Date() }),
  };
}

export type BridgeEncoding = 'gzip' | 'identity';

export interface SignInput {
  action: string;
  timestamp: number;
  nonce: string;
  final: boolean;
  encoding: BridgeEncoding;
  body: Uint8Array;
}

export function bridgeCanonicalString(name: string, i: SignInput): string {
  return [
    BRIDGE_SIGNATURE_PREFIX,
    name,
    i.action,
    String(i.timestamp),
    i.nonce,
    i.final ? '1' : '0',
    i.encoding,
    createHash('sha256').update(i.body).digest('hex'),
  ].join('\n');
}

/** Headers for one signed request. */
export function signBridgeRequest(bridge: Pick<BridgeFile, 'name' | 'secret'>, i: SignInput): Record<string, string> {
  const signature = createHmac('sha256', bridge.secret).update(bridgeCanonicalString(bridge.name, i)).digest('hex');
  return {
    'X-Navette-Action': i.action,
    'X-Navette-Timestamp': String(i.timestamp),
    'X-Navette-Nonce': i.nonce,
    'X-Navette-Final': i.final ? '1' : '0',
    'X-Navette-Encoding': i.encoding,
    'X-Navette-Signature': signature,
  };
}

export interface BridgeClientOptions {
  /** Server clock minus local clock, seconds. */
  skewSeconds?: number;
  fetch?: typeof fetch;
}

export interface BridgeRequestOptions {
  body?: Uint8Array;
  encoding?: BridgeEncoding;
  final?: boolean;
  signal?: AbortSignal;
}

/** Error answer of the bridge (`{ ok: false, code, error }`). */
export class BridgeError extends NavetteError {
  constructor(
    readonly bridgeCode: string,
    message: string,
    readonly status: number,
    details?: Record<string, unknown>,
  ) {
    super(`BRIDGE_${bridgeCode}`, message, details ? { details } : undefined);
    this.name = 'BridgeError';
  }
}

export class BridgeClient {
  readonly url: string;
  private skew: number;
  private readonly fetchFn: typeof fetch;

  constructor(
    baseUrl: string,
    readonly bridge: BridgeFile,
    opts: BridgeClientOptions = {},
  ) {
    this.url = `${baseUrl.replace(/\/+$/, '')}/${bridge.fileName}`;
    this.skew = opts.skewSeconds ?? 0;
    this.fetchFn = opts.fetch ?? fetch;
  }

  get skewSeconds(): number {
    return this.skew;
  }

  /** Send one signed request. Retries once with a corrected clock (within ±1 h) when the bridge reports STALE. */
  async request(action: string, opts: BridgeRequestOptions = {}): Promise<Response> {
    let res = await this.send(action, opts);
    if (res.status === 403 && res.headers.get('x-navette-bridge')) {
      const body = (await res
        .clone()
        .json()
        .catch(() => undefined)) as { code?: string; time?: number } | undefined;
      const skew = typeof body?.time === 'number' ? body.time - Math.floor(Date.now() / 1000) : NaN;
      if (body?.code === 'STALE' && Number.isInteger(skew) && Math.abs(skew) <= MAX_CLOCK_SKEW_SECONDS) {
        this.skew = skew;
        res = await this.send(action, opts);
      }
    }
    return res;
  }

  private async send(action: string, opts: BridgeRequestOptions): Promise<Response> {
    const body = opts.body ?? new Uint8Array();
    const encoding = opts.encoding ?? 'identity';
    const headers = signBridgeRequest(this.bridge, {
      action,
      timestamp: Math.floor(Date.now() / 1000) + this.skew,
      nonce: randomBytes(16).toString('hex'),
      final: opts.final === true,
      encoding,
      body,
    });
    let res: Response;
    try {
      res = await this.fetchFn(this.url, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/octet-stream' },
        body: body.length > 0 ? new Uint8Array(body) : undefined, // a plain Uint8Array is a BodyInit under both Node and DOM typings
        redirect: 'manual',
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : err instanceof Error ? err.message : String(err);
      throw new NavetteError('BRIDGE_UNREACHABLE', `Cannot reach the DB bridge at ${this.redactedUrl()}: ${cause}`, { cause: err });
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      throw new NavetteError(
        'BRIDGE_REDIRECTED',
        `The DB bridge URL redirects (HTTP ${res.status} to ${res.headers.get('location') ?? '?'}): set the environment's public URL to the final address`,
      );
    }
    return res;
  }

  /** The URL with the random name shortened (for messages). */
  redactedUrl(): string {
    return this.url.replace(this.bridge.name, `${this.bridge.name.slice(0, 4)}…`);
  }

  /** JSON action; throws BridgeError on `{ ok: false }` and NavetteError on a non-bridge answer. */
  async json<T extends object>(action: string, opts: BridgeRequestOptions & { params?: unknown } = {}): Promise<T> {
    const body = opts.params !== undefined ? Buffer.from(JSON.stringify(opts.params)) : opts.body;
    const res = await this.request(action, { ...opts, ...(body ? { body } : {}) });
    return readBridgeJson<T>(res, this.redactedUrl());
  }
}

/** Throw unless the response comes from the bridge (header) and is a 2xx. */
export async function assertBridgeResponse(res: Response, where: string): Promise<void> {
  if (res.headers.get('x-navette-bridge')) {
    if (res.ok) return;
    const data = (await res.json().catch(() => undefined)) as { code?: string; error?: string } | undefined;
    throw new BridgeError(data?.code ?? `HTTP_${res.status}`, `DB bridge: ${data?.error ?? `HTTP ${res.status}`}`, res.status, data ? { ...data } : undefined);
  }
  const text = (await res.text().catch(() => '')).slice(0, 400);
  if (/^\s*<\?php/.test(text) && text.includes('Navette temporary database bridge')) {
    throw new NavetteError('BRIDGE_PHP_NOT_EXECUTED', `The web server returned the DB bridge source instead of running it (${where}): PHP is not enabled for that URL`);
  }
  const snippet = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
  throw new NavetteError(
    'BRIDGE_UNEXPECTED_RESPONSE',
    `Unexpected answer from ${where} (HTTP ${res.status}${snippet ? `: ${snippet}` : ''}): check the environment's public URL`,
    { details: { status: res.status } },
  );
}

export async function readBridgeJson<T extends object>(res: Response, where: string): Promise<T> {
  await assertBridgeResponse(res, where);
  const data = (await res.json()) as { ok?: boolean } & T;
  if (data.ok !== true) throw new BridgeError('BAD_RESPONSE', 'DB bridge answered without ok=true', res.status);
  return data;
}

export { BRIDGE_PROTOCOL_VERSION };
