/**
 * Thin, typed wrapper over the Horizon API. Everything that talks to the
 * network goes through here, so the rest of the app (and the tests) deal in
 * plain objects instead of SDK response types.
 */
import { Horizon, NotFoundError } from '@stellar/stellar-sdk';
import { config } from '@/config/config';
import { getRedis } from '@/utils/redis';

export const STELLAR_REQUEST_TIMEOUT_MS = 30_000;

Horizon.AxiosClient.defaults.timeout = STELLAR_REQUEST_TIMEOUT_MS;
Horizon.AxiosClient.interceptors.request.use((request) => {
  request.timeout = STELLAR_REQUEST_TIMEOUT_MS;
  return request;
});

export class HorizonUnavailableError extends Error {
  readonly statusCode = 503;
  readonly retryAfterSeconds: number;

  constructor(message: string, retryAfterSeconds = 5, cause?: unknown) {
    super(message);
    this.name = 'HorizonUnavailableError';
    this.retryAfterSeconds = Math.max(1, Math.ceil(retryAfterSeconds));
    if (cause !== undefined) (this as Error & { cause?: unknown }).cause = cause;
  }
}

function statusOf(err: unknown): number | undefined {
  const e = err as { response?: { status?: number }; status?: number; code?: string | number };
  if (typeof e?.response?.status === 'number') return e.response.status;
  if (typeof e?.status === 'number') return e.status;
  return undefined;
}

function retryAfterOf(err: unknown): number | undefined {
  const e = err as { response?: { headers?: Record<string, string | string[] | undefined> } };
  const raw = e?.response?.headers?.['retry-after'];
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (!val) return undefined;
  const n = Number(val);
  if (Number.isFinite(n) && n > 0) return n;
  const date = Date.parse(val);
  if (Number.isFinite(date)) return Math.max(1, Math.ceil((date - Date.now()) / 1000));
  return undefined;
}

export function isTransientHorizonError(err: unknown): boolean {
  const status = statusOf(err);
  if (status === 429 || status === 503 || status === 504) return true;
  if (status !== undefined && status >= 500) return true;
  const e = err as { name?: string; code?: string; message?: string };
  const code = String(e?.code ?? '');
  if (['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND'].includes(code)) return true;
  const name = String(e?.name ?? '');
  if (name === 'TimeoutError' || name === 'AbortError') return true;
  const msg = String(e?.message ?? '').toLowerCase();
  return msg.includes('timeout') || msg.includes('network error') || msg.includes('socket hang up');
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withHorizonRetry<T>(
  fn: () => Promise<T>,
  opts: { attempts?: number; baseDelayMs?: number } = {},
): Promise<T> {
  const attempts = opts.attempts ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 250;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isTransientHorizonError(err) || attempt >= attempts) break;
      const retryAfter = retryAfterOf(err);
      const backoff = retryAfter ? retryAfter * 1000 : baseDelayMs * 2 ** (attempt - 1);
      await sleep(Math.min(backoff, 5_000));
    }
  }
  if (isTransientHorizonError(lastErr)) {
    const retryAfter = retryAfterOf(lastErr) ?? 5;
    const msg = lastErr instanceof Error && lastErr.message
      ? `Stellar Horizon is temporarily unavailable: ${lastErr.message}`
      : 'Stellar Horizon is temporarily unavailable. Please retry.';
    throw new HorizonUnavailableError(msg, retryAfter, lastErr);
  }
  throw lastErr;
}

/** TTL for cached account balance data (#154). Short so stale balances are
 *  not served for long; long enough to absorb repeated calls within one
 *  checkout flow without hitting the Horizon rate limit. */
const BALANCE_CACHE_TTL_SECONDS = 5;

let server: Horizon.Server | null = null;
const horizon = (): Horizon.Server => (server ??= new Horizon.Server(config.stellar.horizonUrl));

// PERF-013: cap concurrent in-flight Horizon requests so an accidental fan-out
// (e.g. loading balances for every active checkout in parallel) cannot exhaust
// the HTTP connection pool or trigger Horizon's per-IP rate limit.
const MAX_CONCURRENT = 8;
let inflight = 0;
const waiters: Array<() => void> = [];

async function withConcurrencyLimit<T>(fn: () => Promise<T>): Promise<T> {
  if (inflight >= MAX_CONCURRENT) {
    await new Promise<void>((resolve) => waiters.push(resolve));
  }
  inflight++;
  try {
    return await fn();
  } finally {
    inflight--;
    const next = waiters.shift();
    if (next) next();
  }
}

/** A payment-like operation credited to an account. */
export interface IncomingPayment {
  pagingToken: string;
  txHash: string;
  from: string;
  to: string;
  amount: string;
  /** "XLM" for native. */
  assetCode: string;
  assetIssuer: string | null;
}

export interface TransactionInfo {
  hash: string;
  successful: boolean;
  memo: string | null;
  memoType: string;
  sourceAccount: string;
  createdAt: string;
}

export interface Balance {
  assetCode: string;
  assetIssuer: string | null;
  balance: string;
}

type PaymentLike = {
  type: string;
  paging_token: string;
  transaction_hash: string;
  transaction_successful?: boolean;
  from?: string;
  to?: string;
  amount?: string;
  asset_type?: string;
  asset_code?: string;
  asset_issuer?: string;
};

const PAYMENT_TYPES = new Set([
  'payment',
  'path_payment_strict_receive',
  'path_payment_strict_send',
]);

function normalize(record: PaymentLike): IncomingPayment | null {
  if (!PAYMENT_TYPES.has(record.type) || !record.to || !record.amount) return null;
  if (record.transaction_successful === false) return null;
  const native = record.asset_type === 'native';
  return {
    pagingToken: record.paging_token,
    txHash: record.transaction_hash,
    from: record.from ?? '',
    to: record.to,
    amount: record.amount,
    assetCode: native ? 'XLM' : (record.asset_code ?? ''),
    assetIssuer: native ? null : (record.asset_issuer ?? null),
  };
}

/** Payments to `account` after `cursor`, oldest first. Also returns the new cursor. */
export async function fetchPaymentsSince(
  account: string,
  cursor: string,
  limit = 50,
): Promise<{ payments: IncomingPayment[]; cursor: string }> {
  return withConcurrencyLimit(() =>
    withHorizonRetry(async () => {
      const page = await horizon()
        .payments()
        .forAccount(account)
        .cursor(cursor)
        .order('asc')
        .limit(limit)
        .call();
      const records = page.records as unknown as PaymentLike[];
      const payments = records
        .map(normalize)
        .filter((p): p is IncomingPayment => p !== null && p.to === account);
      const last = records.at(-1);
      return { payments, cursor: last ? last.paging_token : cursor };
    }),
  );
}

/** The most recent paging token for an account, so a fresh watcher skips history. */
export async function latestCursor(account: string): Promise<string> {
  return withConcurrencyLimit(() =>
    withHorizonRetry(async () => {
      const page = await horizon().payments().forAccount(account).order('desc').limit(1).call();
      return page.records[0]?.paging_token ?? 'now';
    }),
  );
}

export async function fetchTransaction(hash: string): Promise<TransactionInfo | null> {
  return withConcurrencyLimit(() =>
    withHorizonRetry(async () => {
      try {
        const tx = await horizon().transactions().transaction(hash).call();
        return {
          hash: tx.hash,
          successful: tx.successful,
          memo: tx.memo ?? null,
          memoType: tx.memo_type,
          sourceAccount: tx.source_account,
          createdAt: tx.created_at,
        };
      } catch (err) {
        if (err instanceof NotFoundError) return null;
        throw err;
      }
    }),
  );
}

export async function fetchPaymentsInTransaction(hash: string): Promise<IncomingPayment[]> {
  return withConcurrencyLimit(() =>
    withHorizonRetry(async () => {
      const page = await horizon().operations().forTransaction(hash).limit(100).call();
      return (page.records as unknown as PaymentLike[])
        .map(normalize)
        .filter((p): p is IncomingPayment => p !== null);
    }),
  );
}

export async function loadBalances(account: string): Promise<Balance[]> {
  // Cache Horizon account lookups to avoid repeated API calls for the same
  // account within a short window (#154). The 5-second TTL keeps balances
  // fresh enough for checkout flows while absorbing burst traffic.
  const cacheKey = `stellar:balances:${account}`;
  try {
    const cached = await getRedis().get(cacheKey);
    if (cached) return JSON.parse(cached) as Balance[];
  } catch {
    // Cache miss or Redis error — fall through to live fetch.
  }

  const balances = await withConcurrencyLimit(() =>
    withHorizonRetry(async () => {
      const acct = await horizon().loadAccount(account);
      return acct.balances.map((b) =>
        b.asset_type === 'native'
          ? { assetCode: 'XLM', assetIssuer: null, balance: b.balance }
          : 'asset_code' in b
            ? { assetCode: b.asset_code, assetIssuer: b.asset_issuer, balance: b.balance }
            : { assetCode: b.asset_type, assetIssuer: null, balance: b.balance },
      );
    }),
  );

  try {
    await getRedis().set(cacheKey, JSON.stringify(balances), BALANCE_CACHE_TTL_SECONDS);
  } catch {
    // Best-effort cache write; a failed write still returns the live data.
  }

  return balances;
}

/**
 * Cheap reachability check for /health: one GET on the Horizon root, aborted
 * after `timeoutMs`. Resolves when Horizon answers 2xx; throws otherwise. The
 * error is for the server log only and must never be echoed to clients.
 */
export async function probeHorizon(timeoutMs: number): Promise<void> {
  const res = await fetch(config.stellar.horizonUrl, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  await res.body?.cancel();
  if (!res.ok) throw new Error(`Horizon responded with HTTP ${res.status}`);
}
