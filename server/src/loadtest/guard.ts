import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

/**
 * Load-test safety guard (only installed by ./entry.ts, never by server.ts).
 *
 * Every outbound path the server could use — fetch, http(s).request and the
 * raw net/tls sockets underneath them and the MongoDB driver — is wrapped so a
 * connection to anything other than a loopback host throws and is counted.
 * A load run is only valid while `blocked.count` stays 0.
 *
 * It also serves process stats (memory, event-loop delay, handles, active
 * requests by route, Mongo pool use) on a separate loopback port so the
 * application's own routes stay untouched.
 */

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '::ffff:127.0.0.1']);

export function isLoopbackHost(host: string | undefined | null): boolean {
  if (!host) return true; // node defaults an omitted host to localhost
  return LOOPBACK.has(host.toLowerCase());
}

const blocked = { count: 0, hosts: {} as Record<string, number> };

function refuse(host: string, via: string): Error {
  blocked.count++;
  const key = `${via}:${host}`;
  blocked.hosts[key] = (blocked.hosts[key] ?? 0) + 1;
  console.error(`LOAD TEST GUARD: blocked outbound ${via} connection to ${host}`);
  return new Error(`LOAD TEST GUARD: outbound connection to non-local host "${host}" blocked`);
}

/** Host of a URL-ish target; mongodb+srv and unparsable values count as non-local. */
export function targetHost(target: string): string {
  if (/^mongodb\+srv:/i.test(target)) return 'srv-record';
  const mongo = /^mongodb:\/\/(?:[^@/]*@)?([^/?]+)/i.exec(target);
  if (mongo) {
    // Every host of a replica-set list must be local.
    const hosts = mongo[1].split(',').map((h) => h.replace(/:\d+$/, '').replace(/^\[|\]$/g, ''));
    return hosts.find((h) => !isLoopbackHost(h)) ?? hosts[0];
  }
  try {
    return new URL(target).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return `unparsable:${target.slice(0, 40)}`;
  }
}

type AnyFn = (...args: any[]) => any;

function hostFromRequestArgs(args: unknown[]): string | undefined {
  const [first, second] = args;
  if (typeof first === 'string' || first instanceof URL) return new URL(String(first)).hostname;
  const opts = (first ?? second) as { host?: string; hostname?: string } | undefined;
  return opts?.hostname ?? opts?.host?.replace(/:\d+$/, '');
}

function hostFromConnectArgs(args: unknown[]): { host?: string; path?: string } {
  const [first, second] = args;
  if (typeof first === 'object' && first !== null) {
    const o = first as { host?: string; path?: string };
    return { host: o.host, path: o.path };
  }
  if (typeof first === 'string' && Number.isNaN(Number(first))) return { path: first }; // unix socket
  return { host: typeof second === 'string' ? second : undefined };
}

function wrapRequest(mod: typeof http | typeof https, name: string): void {
  for (const fn of ['request', 'get'] as const) {
    const original = mod[fn] as AnyFn;
    (mod as any)[fn] = function guarded(this: unknown, ...args: unknown[]) {
      const host = hostFromRequestArgs(args);
      if (!isLoopbackHost(host)) throw refuse(String(host), name);
      return original.apply(this, args);
    };
  }
}

function wrapConnect(mod: typeof net | typeof tls, name: string, fns: string[]): void {
  for (const fn of fns) {
    const original = (mod as any)[fn] as AnyFn;
    (mod as any)[fn] = function guarded(this: unknown, ...args: unknown[]) {
      const { host, path } = hostFromConnectArgs(args);
      if (!path && !isLoopbackHost(host)) throw refuse(String(host), name);
      return original.apply(this, args);
    };
  }
}

// Active requests by route class, counted from the HTTP server itself.
const active: Record<string, number> = { chatStream: 0, tts: 0, stt: 0, other: 0 };
const totals: Record<string, number> = { chatStream: 0, tts: 0, stt: 0, other: 0 };
const routeClass = (url = ''): string =>
  /\/(messages|greeting)\/stream/.test(url)
    ? 'chatStream'
    : url.startsWith('/api/tts') && !url.startsWith('/api/tts/health')
      ? 'tts'
      : 'other';

function wrapCreateServer(): void {
  const original = http.createServer as AnyFn;
  (http as any).createServer = function guarded(this: unknown, ...args: unknown[]) {
    const server = original.apply(this, args) as http.Server;
    server.on('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
      const cls = routeClass(req.url);
      active[cls]++;
      totals[cls]++;
      res.once('close', () => active[cls]--);
    });
    return server;
  };
}

const mongoPool = { created: 0, closed: 0, checkedOut: 0, checkedIn: 0, checkOutFailed: 0 };

/** Attach to the MongoDB driver's connection-pool events (called by entry.ts). */
export function trackMongoPool(client: NodeJS.EventEmitter): void {
  client.on('connectionCreated', () => mongoPool.created++);
  client.on('connectionClosed', () => mongoPool.closed++);
  client.on('connectionCheckedOut', () => mongoPool.checkedOut++);
  client.on('connectionCheckedIn', () => mongoPool.checkedIn++);
  client.on('connectionCheckOutFailed', () => mongoPool.checkOutFailed++);
}

let installed = false;

export function installOutboundGuard(): void {
  if (installed) return;
  installed = true;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : (input as Request).url;
    const host = targetHost(url);
    if (!isLoopbackHost(host)) return Promise.reject(refuse(host, 'fetch'));
    return originalFetch(input, init);
  };

  wrapRequest(http, 'http');
  wrapRequest(https, 'https');
  wrapConnect(net, 'net', ['connect', 'createConnection']);
  wrapConnect(tls, 'tls', ['connect']);
  wrapCreateServer();
}

export function startStatsServer(port: number): http.Server {
  // The histogram's samples include its own timer interval, so the reported
  // lag subtracts it (an idle loop reads ~0, not ~resolution).
  const RESOLUTION_MS = 10;
  const loop = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
  loop.enable();
  let elu = performance.eventLoopUtilization();
  let cpu = process.cpuUsage();
  let cpuAt = Date.now();

  const ms = (ns: number) => Math.max(0, Math.round((ns / 1e6 - RESOLUTION_MS) * 100) / 100);

  const server = http.createServer((req, res) => {
    if (!req.url?.startsWith('/__loadtest/stats')) {
      res.writeHead(404).end();
      return;
    }
    const now = Date.now();
    const cpuNow = process.cpuUsage(cpu);
    const eluNow = performance.eventLoopUtilization(elu);
    const resources = process.getActiveResourcesInfo();
    const count = (name: string) => resources.filter((r) => r === name).length;
    const mem = process.memoryUsage();
    const body = {
      ts: now,
      blockedOutbound: blocked.count,
      blockedHosts: blocked.hosts,
      memory: {
        rss: mem.rss,
        heapUsed: mem.heapUsed,
        heapTotal: mem.heapTotal,
        external: mem.external,
        arrayBuffers: mem.arrayBuffers,
      },
      // Since the previous scrape (or reset).
      cpuPercent:
        Math.round(((cpuNow.user + cpuNow.system) / 1000 / (now - cpuAt || 1)) * 1000) / 10,
      eventLoopUtilization: Math.round(eluNow.utilization * 1000) / 1000,
      eventLoopDelayMs: {
        p50: ms(loop.percentile(50)),
        p99: ms(loop.percentile(99)),
        max: ms(loop.max),
        mean: ms(loop.mean),
      },
      handles: {
        total: resources.length,
        tcp: count('TCPSocketWrap') + count('TCPServerWrap'),
        timers: count('Timeout'),
      },
      activeRequests: { ...active },
      totalRequests: { ...totals },
      mongoPool: { ...mongoPool, inUse: mongoPool.checkedOut - mongoPool.checkedIn },
    };
    if (req.url.includes('reset=1')) {
      loop.reset();
      elu = performance.eventLoopUtilization();
      cpu = process.cpuUsage();
      cpuAt = now;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
  });
  server.listen(port, '127.0.0.1');
  server.unref();
  return server;
}
