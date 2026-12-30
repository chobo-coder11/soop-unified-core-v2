import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { WebSocket } from 'ws';
import { loadConfig } from '../src/config.js';
import { CircuitBreaker } from '../src/core/circuit-breaker.js';
import { ConnectionPool } from '../src/core/connection-pool.js';
import { Metrics } from '../src/core/metrics.js';
import { NativeChatConnection } from '../src/core/native-chat.js';
import { RawPacketStore } from '../src/core/raw-store.js';
import { SingleFlightCache } from '../src/core/single-flight-cache.js';
import { SoopHttpClient } from '../src/http/soop-http.js';
import { decodePacket } from '../src/protocol/decoders.js';
import { buildPacket, parsePacket } from '../src/protocol/packet.js';
import { ApiServer } from '../src/server/api-server.js';
import { WsHub } from '../src/server/ws-hub.js';

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const listen = async (server: http.Server | net.Server) => {
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  return (server.address() as net.AddressInfo).port;
};
const live = (extra = {}) => ({ streamerId: 's', online: true, bno: '1', chatNo: '1', channelDomain: '127.0.0.1', channelPort: 1, ...extra });

/** Pool whose upstream lookups never resolve, so no network is used. */
const makePool = (idleMs: number, liveDetail: () => Promise<any> = () => new Promise(() => {})) => {
  const metrics = new Metrics();
  return new ConnectionPool({ ...loadConfig(), streamIdleTtlMs: idleMs }, { native: { directHttp: () => ({ liveDetail }) } } as any, new RawPacketStore(), metrics);
};

test('opcode 4 user list is decoded as (id, nickname, flags) triples', () => {
  const event = decodePacket('s', parsePacket(buildPacket(4, ['', '1', 'alice', '앨리스', '0', 'bob(2)', '밥', '65536', ''].join('\f'))));
  assert.equal(event.payload?.changeType, '1');
  assert.deepEqual(event.payload?.userIds, ['alice', 'bob']);
  assert.deepEqual(event.payload?.users, [{ id: 'alice', nickname: '앨리스', flags: '0' }, { id: 'bob', nickname: '밥', flags: '65536' }]);
});

test('pinning a stream during its idle countdown keeps it alive', async () => {
  const pool = makePool(20);
  await pool.acquire('s'); pool.release('s'); await pool.pin('s'); await wait(50);
  assert.equal(pool.list().length, 1);
  await pool.close();
});

test('re-acquiring cancels every pending idle countdown', async () => {
  const pool = makePool(20);
  await pool.acquire('s'); pool.release('s'); await pool.unpin('s'); await pool.acquire('s'); await wait(50);
  assert.equal(pool.list().length, 1);
  await pool.close();
});

test('a new subscriber restarts a terminally blocked connection', async () => {
  let calls = 0;
  const pool = makePool(60_000, async () => { calls++; return live({ passwordProtected: true }); });
  await pool.acquire('s'); await wait(10);
  assert.equal(pool.list()[0].state, 'blocked');
  await pool.acquire('s'); await wait(10);
  assert.equal(calls, 2);
  await pool.close();
});

test('stopping during live lookup never opens a socket', async () => {
  let sockets = 0;
  const server = net.createServer(s => { sockets++; s.on('error', () => {}); s.destroy(); });
  const port = await listen(server);
  let resolve!: (v: any) => void;
  const conn = new NativeChatConnection('s', { liveDetail: () => new Promise(r => { resolve = r; }) } as any);
  const started = conn.start();
  await conn.stop();
  resolve(live({ channelPort: port - 1 }));
  await started; await wait(30);
  assert.equal(sockets, 0);
  assert.equal(conn.state, 'closed');
  server.close();
});

test('a socket that never opened does not report DISCONNECTED and keeps its real error', async () => {
  const server = net.createServer(); const port = await listen(server); await new Promise(r => server.close(r));
  const conn = new NativeChatConnection('s', { liveDetail: async () => live({ channelPort: port - 1 }) } as any);
  const types: string[] = []; conn.on('event', e => types.push(e.type));
  await conn.start(); await wait(10);
  assert.equal(types.includes('DISCONNECTED'), false);
  assert.match(String(conn.diagnostics().lastError), /ECONNREFUSED/);
  await conn.stop();
});

test('offline polling does not use up the protocol retry budget', () => {
  const conn = new NativeChatConnection('s', {} as any) as any;
  for (let i = 0; i < 6; i++) { conn.scheduleReconnect('stream offline'); clearTimeout(conn.retry); conn.retry = undefined; }
  let terminal = false; conn.on('terminal', () => { terminal = true; });
  conn.scheduleReconnect('malformed packet'); clearTimeout(conn.retry);
  assert.equal(terminal, false);
});

test('chat text cannot inject protocol fields', async () => {
  const conn = new NativeChatConnection('s', {} as any, { cookie: { AuthTicket: 't' } }) as any;
  const sent: string[] = []; conn.state = 'entered'; conn.ws = { readyState: WebSocket.OPEN, send: (x: string) => sent.push(x) };
  await assert.rejects(conn.sendChat('hi\fextra'), /invalid chat message/);
  await assert.rejects(conn.sendWhisper('bob', 'hi\u001b\t'), /invalid whisper message/);
  assert.equal(sent.length, 0);
});

test('concurrent failures open the circuit once', () => {
  const b = new CircuitBreaker('native', true, 3, 1000, 100_000);
  for (let i = 0; i < 8; i++) b.recordFailure('x');
  assert.equal(b.snapshot().openCount, 1);
  assert.equal(b.snapshot().currentCooldownMs, 1000);
});

test('an older load cannot overwrite or untrack a newer bypass load', async () => {
  const cache = new SingleFlightCache<string>(60_000); const resolvers: Array<(v: string) => void> = [];
  const load = () => new Promise<string>(r => resolvers.push(r));
  const old = cache.get('k', load), fresh = cache.get('k', load, true);
  resolvers[1]('new'); await fresh; resolvers[0]('old'); await old;
  assert.equal(await cache.get('k', async () => 'reload'), 'new');
});

test('HTTP timeout also covers a stalled response body', async () => {
  const server = http.createServer((_q, r) => { r.writeHead(200, { 'content-type': 'application/json' }); r.write('{'); });
  const port = await listen(server); const realFetch = globalThis.fetch;
  globalThis.fetch = ((_u: any, init: any) => realFetch(`http://127.0.0.1:${port}`, init)) as any;
  try {
    const result = await Promise.race([new SoopHttpClient(50).station('s').then(() => 'ok', () => 'rejected'), wait(500).then(() => 'hung')]);
    assert.equal(result, 'rejected');
  } finally { globalThis.fetch = realFetch; server.closeAllConnections(); server.close(); }
});

const makeApi = async (extra = {}) => {
  const pool = Object.assign(new EventEmitter(), { list: () => [], release() {}, acquire: async () => ({}) });
  const service = { pool, metrics: new Metrics(), providers: { health: () => [] }, raw: new RawPacketStore() };
  const api = new ApiServer(service as any, { ...loadConfig(), apiKey: undefined, ...extra });
  return { api, port: await listen(api.server) };
};
const rawRequest = (port: number, text: string) => new Promise<string>(resolve => {
  let out = ''; const s = net.connect(port, '127.0.0.1', () => s.write(text));
  s.on('data', d => { out += d; }); s.on('close', () => resolve(out)); s.on('error', () => resolve(out)); s.setTimeout(500, () => s.destroy());
});

test('malformed request targets get 400 instead of crashing the process', async () => {
  const { api, port } = await makeApi(); const crashes: unknown[] = [];
  const onCrash = (e: unknown) => { crashes.push(e); };
  const saved = { u: process.listeners('unhandledRejection'), x: process.listeners('uncaughtException') };
  process.removeAllListeners('unhandledRejection'); process.removeAllListeners('uncaughtException');
  process.on('unhandledRejection', onCrash); process.on('uncaughtException', onCrash);
  let plain = '';
  try {
    plain = await rawRequest(port, 'GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    await rawRequest(port, 'GET // HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    await wait(20);
  } finally {
    process.removeAllListeners('unhandledRejection'); process.removeAllListeners('uncaughtException');
    for (const l of saved.u) process.on('unhandledRejection', l); for (const l of saved.x) process.on('uncaughtException', l);
    api.server.closeAllConnections(); await api.close();
  }
  assert.deepEqual(crashes, []);
  assert.match(plain, /^HTTP\/1\.1 400/);
});

test('API key guessing is rate limited', async () => {
  const { api, port } = await makeApi({ apiKey: 'secret', rateLimitPerMinute: 2 });
  const statuses: number[] = [];
  for (let i = 0; i < 3; i++) statuses.push((await fetch(`http://127.0.0.1:${port}/v1/health`, { headers: { 'x-api-key': 'bad' } })).status);
  assert.deepEqual(statuses, [401, 401, 429]);
  api.server.closeAllConnections(); await api.close();
});

test('health reports the package version', async () => {
  const { api, port } = await makeApi();
  const body: any = await (await fetch(`http://127.0.0.1:${port}/v1/health`)).json();
  assert.equal(body.version, JSON.parse(readFileSync('package.json', 'utf8')).version);
  api.server.closeAllConnections(); await api.close();
});

test('resume from a sequence the server never issued is unavailable', async () => {
  const pool = Object.assign(new EventEmitter(), { acquire: async () => ({}), release() {} });
  const hub = new WsHub({ pool, metrics: new Metrics() } as any, loadConfig()); const out: any[] = [];
  const ws: any = { bufferedAmount: 0, send: (s: string) => out.push(JSON.parse(s)) };
  (hub as any).resume(ws, { subs: new Map() }, 5000);
  assert.equal(out[0].type, 'resume_unavailable');
  await hub.close();
});

test('resume interrupted by backpressure reports everything it skipped', async () => {
  const pool = Object.assign(new EventEmitter(), { acquire: async () => ({}), release() {} });
  const hub = new WsHub({ pool, metrics: new Metrics() } as any, loadConfig());
  for (let i = 0; i < 5; i++) pool.emit('event', { streamerId: 's', code: 5, type: 'CHAT_MESSAGE', category: 'chat' });
  const st: any = { subs: new Map([['s', null]]) };
  (hub as any).resume({ bufferedAmount: 1e9, send() {} }, st, 0);
  assert.deepEqual([st.gapFrom, st.gapTo], [1, 5]);
  await hub.close();
});

test('closing a client releases each stream exactly once', async () => {
  let releases = 0;
  const pool = Object.assign(new EventEmitter(), { acquire: async () => ({}), release() { releases++; } });
  const hub = new WsHub({ pool, metrics: new Metrics() } as any, loadConfig());
  const ws: any = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, send() {} });
  hub.wss.emit('connection', ws, {});
  ws.emit('message', Buffer.from('{"action":"subscribe","streamers":["s"]}')); await wait(5);
  ws.emit('message', Buffer.from('{"action":"unsubscribe","streamers":["s"]}')); ws.readyState = 3; ws.emit('close'); await wait(5);
  assert.equal(releases, 1);
  await hub.close();
});
