import { connect as netConnect } from 'node:net';
import { URL } from 'node:url';
import { config } from '@/config/config';

/**
 * Minimal Redis client over RESP for the small subset the app uses (cache with
 * TTL). When REDIS_URL is not configured, an in-memory stand-in is used so the
 * app works without a Redis server. The method names match node-redis, so a
 * real client can replace this file without touching call sites.
 */
class MemoryRedis {
  private store = new Map<string, { value: string; expiresAt: number | null }>();

  async ping(): Promise<string> {
    return 'PONG';
  }

  async get(key: string): Promise<string | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<'OK'> {
    this.store.set(key, {
      value,
      expiresAt: ttlSeconds ? Date.now() + ttlSeconds * 1000 : null,
    });
    return 'OK';
  }

  async del(key: string): Promise<number> {
    return this.store.delete(key) ? 1 : 0;
  }

  async flushAll(): Promise<'OK'> {
    this.store.clear();
    return 'OK';
  }

  async quit(): Promise<'OK'> {
    this.store.clear();
    return 'OK';
  }
}

function encodeCommand(args: string[]): string {
  let out = `*${args.length}\r\n`;
  for (const arg of args) {
    out += `$${Buffer.byteLength(arg)}\r\n${arg}\r\n`;
  }
  return out;
}

class TcpRedis {
  private socket: ReturnType<typeof netConnect> | null = null;
  private buffer = Buffer.alloc(0);
  private pending: {
    resolve: (v: unknown) => void;
    reject: (e: Error) => void;
  }[] = [];

  constructor(private readonly url: string) {}

  async connect(timeoutMs = 5000): Promise<void> {
    const u = new URL(this.url);
    const port = Number(u.port || 6379);
    const host = u.hostname || '127.0.0.1';
    await new Promise<void>((resolve, reject) => {
      const socket = netConnect({ host, port });
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(err);
      };
      socket.setTimeout(timeoutMs);
      socket.once('error', fail);
      socket.once('timeout', () => fail(new Error(`Redis connection timed out after ${timeoutMs}ms`)));
      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        socket.setTimeout(0);
        socket.off('error', fail);
        this.socket = socket;
        socket.on('data', (chunk: Buffer) => this.onData(chunk));
        socket.on('error', (err: Error) => this.failAll(err));
        socket.on('close', () => this.failAll(new Error('Redis connection closed')));
        resolve();
      });
    });
    try {
      if (u.password) {
        const user = decodeURIComponent(u.username || '');
        const authRes = user
          ? await this.send('AUTH', user, decodeURIComponent(u.password))
          : await this.send('AUTH', decodeURIComponent(u.password));
        if (authRes instanceof Error) throw authRes;
      }
      if (u.pathname && u.pathname !== '/') {
        const db = u.pathname.slice(1);
        if (db) {
          const sel = await this.send('SELECT', db);
          if (sel instanceof Error) throw sel;
        }
      }
    } catch (err) {
      this.socket?.destroy();
      this.socket = null;
      throw err;
    }
  }

  private failAll(err: Error): void {
    if (this.socket && !this.socket.destroyed) this.socket.destroy();
    this.socket = null;
    while (this.pending.length) this.pending.shift()!.reject(err);
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    this.drain();
  }

  private drain(): void {
    while (this.pending.length) {
      const parsed = this.parseReply(0);
      if (!parsed) return;
      this.buffer = this.buffer.subarray(parsed.next);
      this.pending.shift()!.resolve(parsed.value);
    }
  }

  private parseReply(offset: number): { value: unknown; next: number } | null {
    if (offset >= this.buffer.length) return null;
    const prefix = String.fromCharCode(this.buffer[offset]);
    const lineEnd = this.buffer.indexOf('\r\n', offset);
    if (lineEnd === -1) return null;
    const line = this.buffer.toString('utf8', offset + 1, lineEnd);
    if (prefix === '+') return { value: line, next: lineEnd + 2 };
    if (prefix === '-') return { value: new Error(line), next: lineEnd + 2 };
    if (prefix === ':') return { value: Number.parseInt(line, 10), next: lineEnd + 2 };
    if (prefix === '$') {
      const len = Number.parseInt(line, 10);
      if (len === -1) return { value: null, next: lineEnd + 2 };
      const start = lineEnd + 2;
      const end = start + len;
      if (this.buffer.length < end + 2) return null;
      return { value: this.buffer.toString('utf8', start, end), next: end + 2 };
    }
    if (prefix === '*') {
      const count = Number.parseInt(line, 10);
      if (count === -1) return { value: null, next: lineEnd + 2 };
      let next = lineEnd + 2;
      const items: unknown[] = [];
      for (let i = 0; i < count; i++) {
        const item = this.parseReply(next);
        if (!item) return null;
        if (item.value instanceof Error) return { value: item.value, next: item.next };
        items.push(item.value);
        next = item.next;
      }
      return { value: items, next };
    }
    return { value: new Error(`Unknown RESP type: ${prefix}`), next: lineEnd + 2 };
  }

  private send(...args: string[]): Promise<unknown> {
    const socket = this.socket;
    if (!socket || socket.destroyed) return Promise.reject(new Error('Redis not connected'));
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      socket.write(encodeCommand(args), (err) => {
        if (err) {
          this.pending.pop();
          reject(err);
        }
      });
    });
  }

  async ping(): Promise<string> {
    const res = await this.send('PING');
    if (res instanceof Error) throw res;
    return String(res);
  }

  async get(key: string): Promise<string | null> {
    const res = await this.send('GET', key);
    if (res instanceof Error) throw res;
    return (res as string | null) ?? null;
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<'OK'> {
    const res =
      ttlSeconds && ttlSeconds > 0
        ? await this.send('SET', key, value, 'EX', String(ttlSeconds))
        : await this.send('SET', key, value);
    if (res instanceof Error) throw res;
    return 'OK';
  }

  async del(key: string): Promise<number> {
    const res = await this.send('DEL', key);
    if (res instanceof Error) throw res;
    return Number(res);
  }

  async flushAll(): Promise<'OK'> {
    const res = await this.send('FLUSHALL');
    if (res instanceof Error) throw res;
    return 'OK';
  }

  async quit(): Promise<'OK'> {
    try {
      const res = await this.send('QUIT');
      if (res instanceof Error) throw res;
    } finally {
      this.socket?.end();
      this.socket = null;
    }
    return 'OK';
  }
}

export interface RedisLike {
  ping(): Promise<string>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds?: number): Promise<'OK'>;
  del(key: string): Promise<number>;
  flushAll(): Promise<'OK'>;
  quit(): Promise<'OK'>;
}

let client: RedisLike | null = null;

export async function connectRedis(): Promise<RedisLike> {
  if (client) return client;
  if (config.redis.url) {
    const tcp = new TcpRedis(config.redis.url);
    await tcp.connect();
    client = tcp;
    return client;
  }
  client = new MemoryRedis();
  return client;
}

export function getRedis(): RedisLike {
  if (!client) throw new Error('Redis not connected. Call connectRedis() first.');
  return client;
}

export function resetRedisForTests(): void {
  client = null;
}
