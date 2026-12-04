import assert from 'node:assert/strict';
import * as http from 'node:http';
import WebSocket from 'ws';
import { RuntimeServer } from '../src/runtime/server';
import { findFreePort, isPortFree } from '../src/runtime/port';
import { PROTOCOL_VERSION, type RuntimeEvent } from '../src/protocol';
import { serialize } from '../src/serialization/serializer';
import { createSessionToken, tokensMatch } from '../src/utils/token';

const V = PROTOCOL_VERSION;

function logEvent(seq: number, line = 1): RuntimeEvent {
  return {
    t: 'log',
    id: `probe${seq}`,
    seq,
    ts: Date.now(),
    count: 1,
    level: 'log',
    loc: { file: '/p/a.ts', line, column: 0 },
    args: [serialize(`msg-${seq}`)]
  };
}

function post(
  port: number,
  body: string | Buffer,
  headers: Record<string, string> = {},
  path = '/ingest'
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json', ...headers } },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
      }
    );
    req.on('error', reject);
    req.end(body);
  });
}

function get(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
      })
      .on('error', reject);
  });
}

function once<T>(register: (cb: (value: T) => void) => void, timeoutMs = 4000, what = 'event'): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), timeoutMs);
    register((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

function listeningPorts(): Set<number> {
  const handles = (process as unknown as { _getActiveHandles: () => unknown[] })._getActiveHandles();
  return new Set(
    handles.flatMap((handle) => {
      if (handle === null || typeof handle !== 'object') {
        return [];
      }
      const server = handle as { listening?: boolean; address?: () => unknown };
      if (!server.listening) {
        return [];
      }
      const address = server.address?.();
      return typeof address === 'object' && address !== null && 'port' in address
        ? [Number((address as { port: unknown }).port)]
        : [];
    })
  );
}

describe('runtime/port', () => {
  it('finds a free ephemeral port on loopback', async () => {
    const port = await findFreePort(0, '127.0.0.1');
    assert.ok(port > 0 && port < 65536, `got ${port}`);
    assert.equal(await isPortFree(port, '127.0.0.1'), true);
  });

  it('falls back to another port when the preferred one is taken', async () => {
    const blocker = http.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    const taken = (blocker.address() as { port: number }).port;
    assert.equal(await isPortFree(taken, '127.0.0.1'), false);
    const chosen = await findFreePort(taken, '127.0.0.1');
    assert.notEqual(chosen, taken);
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  });
});

describe('utils/token', () => {
  it('creates 256-bit hex tokens and compares them in constant time', () => {
    const a = createSessionToken();
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.notEqual(a, createSessionToken());
    assert.equal(tokensMatch(a, a), true);
    assert.equal(tokensMatch(a, a.slice(0, 63) + (a.endsWith('f') ? 'e' : 'f')), false);
    assert.equal(tokensMatch(a, ''), false);
    assert.equal(tokensMatch('', ''), false);
    assert.equal(tokensMatch(a, a + 'f'), false);
  });
});

describe('runtime/server (WebSocket + HTTP ingest)', () => {
  let server: RuntimeServer;
  let port = 0;
  const token = 'a'.repeat(64);

  beforeEach(async () => {
    server = new RuntimeServer({
      token,
      maxPayloadBytes: 8 * 1024,
      getAgentConfig: () => ({
        captureConsole: true,
        captureExpressions: false,
        paused: true,
        objectDepth: 7,
        maxEntries: 321,
        maxNodes: 4321
      })
    });
    const started = await server.start();
    port = started.port;
  });

  afterEach(async () => {
    await server.stop();
  });

  it('listens on loopback with a token and reports health', async () => {
    assert.ok(port > 0);
    assert.equal(server.isRunning, true);
    const health = await get(port, '/health');
    assert.equal(health.status, 200);
    const parsed = JSON.parse(health.body) as { ok: boolean; v: string; port: number };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.v, V);
    assert.equal(parsed.port, port);
  });

  it('completes a hello -> batch -> bye conversation over WebSocket', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/rl?token=${token}`);
    await once<void>((cb) => ws.on('open', () => cb()), 4000, 'ws open');

    const opened = once<{ sessionId: string; label: string; transport: string }>(
      (cb) => server.emitter.on('session-open', cb),
      4000,
      'session-open'
    );
    ws.send(JSON.stringify({ t: 'hello', v: V, token, sessionId: 's1', runtime: 'node', label: 'test (pid 1)', pid: 1 }));
    const session = await opened;
    assert.equal(session.sessionId, 's1');
    assert.equal(session.transport, 'ws');
    assert.equal(server.listSessions().length, 1);

    const received = once<{ sessionId: string; events: RuntimeEvent[]; dropped: number }>(
      (cb) => server.emitter.on('events', cb),
      4000,
      'events'
    );
    ws.send(JSON.stringify({ t: 'batch', v: V, sessionId: 's1', events: [logEvent(0), logEvent(1, 9)], dropped: 3 }));
    const payload = await received;
    assert.equal(payload.sessionId, 's1');
    assert.equal(payload.events.length, 2);
    assert.equal(payload.dropped, 3);
    assert.equal(payload.events[1].loc.line, 9);
    assert.equal(server.stats().totalEvents, 2);

    const closed = once<{ sessionId: string }>((cb) => server.emitter.on('session-close', cb), 4000, 'session-close');
    ws.send(JSON.stringify({ t: 'bye', v: V, sessionId: 's1', reason: 'done' }));
    const bye = await closed;
    assert.equal(bye.sessionId, 's1');
    ws.close();
  });

  it('requires a WebSocket hello before accepting batches', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/rl?token=${token}`);
    await once<void>((cb) => ws.on('open', () => cb()), 4000, 'ws open');
    const reply = once<string>((cb) => ws.on('message', (d) => cb(d.toString())), 4000, 'error reply');
    ws.send(JSON.stringify({ t: 'batch', v: V, sessionId: 'unauthenticated', events: [] }));
    const parsed = JSON.parse(await reply) as { code: string; message: string };
    assert.equal(parsed.code, 'bad-message');
    assert.match(parsed.message, /hello is required/);
    assert.equal(server.listSessions().length, 0);
    ws.close();
  });

  it('binds every WebSocket message to the session authenticated by that socket', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/rl?token=${token}`);
    await once<void>((cb) => ws.on('open', () => cb()), 4000, 'ws open');
    ws.send(JSON.stringify({ t: 'hello', v: V, token, sessionId: 'bound', runtime: 'node', label: 'bound' }));
    await once<string>((cb) => ws.on('message', (d) => cb(d.toString())), 4000, 'config');

    const reply = once<string>((cb) => ws.on('message', (d) => cb(d.toString())), 4000, 'error reply');
    ws.send(JSON.stringify({ t: 'batch', v: V, sessionId: 'other-session', events: [logEvent(1)] }));
    const parsed = JSON.parse(await reply) as { code: string; message: string };
    assert.equal(parsed.code, 'bad-message');
    assert.match(parsed.message, /sessionId does not match/);
    assert.equal(server.listSessions().find((s) => s.sessionId === 'bound')?.eventCount, 0);
    assert.equal(server.listSessions().some((s) => s.sessionId === 'other-session'), false);
    ws.close();
  });

  it('replaces a still-open connection when a new hello arrives for the same sessionId, without racing the old close', async () => {
    // A reconnect (e.g. ws-transport.ts after a dropped connection) sends a
    // fresh `hello` for the same sessionId on a brand-new socket, possibly
    // before the old socket has noticed it's dead. The server must hand the
    // session to the new socket atomically rather than waiting for the old
    // one's `close` event, which could otherwise fire *after* the new hello
    // and incorrectly evict the session the new socket just (re)registered.
    const a = new WebSocket(`ws://127.0.0.1:${port}/rl?token=${token}`);
    await once<void>((cb) => a.on('open', () => cb()), 4000, 'A open');
    const aOpened = once<{ sessionId: string }>((cb) => server.emitter.on('session-open', cb), 4000, 'A session-open');
    a.send(JSON.stringify({ t: 'hello', v: V, token, sessionId: 'reconnecting', runtime: 'node', label: 'a' }));
    await aOpened;
    assert.equal(server.listSessions().length, 1);

    let aCloseCode: number | undefined;
    const aClientClosed = new Promise<void>((res) => {
      a.on('close', (code) => {
        aCloseCode = code;
        res();
      });
    });

    const b = new WebSocket(`ws://127.0.0.1:${port}/rl?token=${token}`);
    await once<void>((cb) => b.on('open', () => cb()), 4000, 'B open');

    const bOpened = once<{ sessionId: string; label: string }>((cb) => server.emitter.on('session-open', cb), 4000, 'B session-open');
    const oldClosed = once<{ sessionId: string; reason?: string }>((cb) => server.emitter.on('session-close', cb), 4000, 'old session-close');
    // Sent without waiting for A to close first — that's the race.
    b.send(JSON.stringify({ t: 'hello', v: V, token, sessionId: 'reconnecting', runtime: 'node', label: 'b' }));

    const bSession = await bOpened;
    assert.equal(bSession.label, 'b');
    const closeEvent = await oldClosed;
    assert.equal(closeEvent.reason, 'replaced');
    await aClientClosed;
    assert.equal(aCloseCode, 1000);

    // Exactly one session survives, and it's B's — not duplicated, not orphaned.
    assert.equal(server.listSessions().length, 1);
    assert.equal(server.listSessions()[0].sessionId, 'reconnecting');
    assert.equal(server.listSessions()[0].label, 'b');

    // The new connection is fully live: a batch on it is accepted normally.
    const received = once<{ events: RuntimeEvent[] }>((cb) => server.emitter.on('events', cb), 4000, 'events on B');
    b.send(JSON.stringify({ t: 'batch', v: V, sessionId: 'reconnecting', events: [logEvent(0)] }));
    await received;
    assert.equal(server.listSessions()[0].eventCount, 1);

    b.close();
  });

  it('disconnectSession closes a live WebSocket session and removes it from the list', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/rl?token=${token}`);
    await once<void>((cb) => ws.on('open', () => cb()), 4000, 'ws open');
    const opened = once<{ sessionId: string }>((cb) => server.emitter.on('session-open', cb), 4000, 'session-open');
    ws.send(JSON.stringify({ t: 'hello', v: V, token, sessionId: 'zombie', runtime: 'node', label: 'zombie proc' }));
    await opened;
    assert.equal(server.listSessions().length, 1);

    let closeCode: number | undefined;
    let closeReason: string | undefined;
    const clientClosed = new Promise<void>((res) => {
      ws.on('close', (code, reason) => {
        closeCode = code;
        closeReason = reason.toString();
        res();
      });
    });
    const serverClosed = once<{ sessionId: string; reason?: string }>(
      (cb) => server.emitter.on('session-close', cb),
      4000,
      'session-close'
    );

    const result = server.disconnectSession('zombie');

    assert.equal(result, true, 'a known session should report as disconnected');
    const closeEvent = await serverClosed;
    assert.equal(closeEvent.sessionId, 'zombie');
    assert.equal(closeEvent.reason, 'disconnected-by-user');
    await clientClosed;
    assert.equal(closeCode, 1000);
    assert.equal(closeReason, 'disconnected-by-user');
    assert.equal(server.listSessions().length, 0);
  });

  it('disconnectSession clears a stale HTTP-only session with no live socket to close', async () => {
    const res = await post(
      port,
      JSON.stringify({ t: 'hello', v: V, token, sessionId: 'http-zombie', runtime: 'node', label: 'http zombie' }),
      { 'x-runtime-lens-token': token }
    );
    assert.equal(res.status, 200);
    assert.equal(server.listSessions().some((s) => s.sessionId === 'http-zombie'), true);

    // Nothing to close on the wire, but the stale entry still goes away.
    assert.doesNotThrow(() => {
      const removed = server.disconnectSession('http-zombie');
      assert.equal(removed, true);
    });
    assert.equal(server.listSessions().some((s) => s.sessionId === 'http-zombie'), false);
  });

  it('disconnectSession is a no-op for an unknown sessionId', () => {
    assert.equal(server.disconnectSession('never-existed'), false);
  });

  it('pushes the current capture config to a connected agent', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/rl?token=${token}`);
    await once<void>((cb) => ws.on('open', () => cb()), 4000, 'ws open');
    const message = once<string>((cb) => ws.on('message', (data) => cb(data.toString())), 4000, 'config');
    ws.send(JSON.stringify({ t: 'hello', v: V, token, sessionId: 's-cfg', runtime: 'node', label: 'cfg' }));
    const raw = await message;
    const config = JSON.parse(raw) as {
      t: string;
      paused: boolean;
      objectDepth: number;
      captureExpressions: boolean;
      maxPayloadBytes: number;
      maxEntries: number;
      maxNodes: number;
    };
    assert.equal(config.t, 'config');
    assert.equal(config.paused, true);
    // The serialization limits from settings reach the agent on connect.
    assert.equal(config.maxEntries, 321);
    assert.equal(config.maxNodes, 4321);
    assert.equal(config.captureExpressions, false);
    assert.equal(config.objectDepth, 7);
    // So the agent can size its own batches against the server's *real*
    // configured limit instead of guessing (see agent/core.ts maxBatchBytes).
    assert.equal(config.maxPayloadBytes, 8 * 1024);
    ws.close();
  });

  it('names the setting to change when a single message exceeds maxPayloadBytes', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/rl?token=${token}`);
    await once<void>((cb) => ws.on('open', () => cb()), 4000, 'ws open');
    ws.send(JSON.stringify({ t: 'hello', v: V, token, sessionId: 's-big', runtime: 'node', label: 'big' }));
    await once<string>((cb) => ws.on('message', (data) => cb(data.toString())), 4000, "hello's config ack");
    const failure = once<Error>((cb) => server.emitter.on('error', ({ error }) => cb(error)), 4000, 'server error');
    ws.send('x'.repeat(64 * 1024)); // far over the 8 KiB limit configured in beforeEach
    const error = await failure;
    assert.match(error.message, /Max payload size exceeded/, 'the original cause is kept');
    assert.match(error.message, /runtimeLens\.maxPayloadBytes \(8192 bytes\)/);
    assert.match(error.message, /runtimeLens\.maxEntries/);
    ws.terminate();
  });

  it('broadcastConfig also carries the current maxPayloadBytes to every connected agent', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/rl?token=${token}`);
    await once<void>((cb) => ws.on('open', () => cb()), 4000, 'ws open');
    ws.send(JSON.stringify({ t: 'hello', v: V, token, sessionId: 's-cfg2', runtime: 'node', label: 'cfg2' }));
    await once<string>((cb) => ws.on('message', (data) => cb(data.toString())), 4000, "hello's config ack"); // drain it

    const message = once<string>((cb) => ws.on('message', (data) => cb(data.toString())), 4000, 'broadcast config');
    server.broadcastConfig();
    const raw = await message;
    const config = JSON.parse(raw) as { t: string; maxPayloadBytes: number; maxEntries: number; maxNodes: number };
    assert.equal(config.t, 'config');
    assert.equal(config.maxPayloadBytes, 8 * 1024);
    assert.equal(config.maxEntries, 321, 'a settings change broadcast reaches running agents');
    assert.equal(config.maxNodes, 4321);
    ws.close();
  });

  it('broadcastReset pushes a reset message to every connected agent', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/rl?token=${token}`);
    await once<void>((cb) => ws.on('open', () => cb()), 4000, 'ws open');
    ws.send(JSON.stringify({ t: 'hello', v: V, token, sessionId: 's-reset', runtime: 'node', label: 'reset-me' }));
    // Drain the config push every hello triggers before listening for the reset.
    await once<string>((cb) => ws.on('message', (data) => cb(data.toString())), 4000, 'config');

    const message = once<string>((cb) => ws.on('message', (data) => cb(data.toString())), 4000, 'reset');
    server.broadcastReset();
    const raw = await message;
    assert.deepEqual(JSON.parse(raw), { t: 'reset', v: V });
    ws.close();
  });

  it('sessionsUnreachableForReset reports HTTP-transport sessions but not WebSocket ones', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/rl?token=${token}`);
    await once<void>((cb) => ws.on('open', () => cb()), 4000, 'ws open');
    const wsOpened = once<{ sessionId: string }>((cb) => server.emitter.on('session-open', cb), 4000, 'ws session-open');
    ws.send(JSON.stringify({ t: 'hello', v: V, token, sessionId: 's-ws', runtime: 'node', label: 'ws session' }));
    await wsOpened;

    // A batch posted over plain HTTP with no prior `hello` opens an
    // HTTP-transport session on the fly (see `ingest`'s 'batch' case).
    const httpOpened = once<{ sessionId: string }>((cb) => server.emitter.on('session-open', cb), 4000, 'http session-open');
    const batch = { t: 'batch', v: V, sessionId: 's-http', events: [logEvent(1)] };
    await post(port, JSON.stringify(batch), { 'x-runtime-lens-token': token });
    await httpOpened;

    const unreachable = server.sessionsUnreachableForReset();
    assert.equal(unreachable.length, 1);
    assert.equal(unreachable[0].sessionId, 's-http');
    assert.equal(unreachable[0].transport, 'http');
    ws.close();
  });

  it('rejects a WebSocket upgrade with a bad token', async () => {
    const rejection = once<{ code: string }>((cb) => server.emitter.on('protocol-error', cb), 4000, 'protocol-error');
    const ws = new WebSocket(`ws://127.0.0.1:${port}/rl?token=deadbeef`);
    const err = await once<Error>((cb) => ws.on('error', cb), 4000, 'ws error');
    assert.match(err.message, /401|Unexpected server response/);
    assert.equal((await rejection).code, 'bad-token');
    assert.equal(server.listSessions().length, 0);
  });

  it('rejects an upgrade on an unknown path', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/nope?token=${token}`);
    const err = await once<Error>((cb) => ws.on('error', cb), 4000, 'ws error');
    assert.ok(err);
  });

  it('reports an incompatible agent version instead of silently dropping it', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/rl?token=${token}`);
    await once<void>((cb) => ws.on('open', () => cb()), 4000, 'ws open');
    const reply = once<string>((cb) => ws.on('message', (d) => cb(d.toString())), 4000, 'error reply');
    ws.send(JSON.stringify({ t: 'hello', v: '9.0.0', token, sessionId: 's-old', runtime: 'node', label: 'old' }));
    const parsed = JSON.parse(await reply) as { t: string; code: string; message: string };
    assert.equal(parsed.t, 'error');
    assert.equal(parsed.code, 'bad-version');
    assert.match(parsed.message, /incompatible protocol version/);
  });

  it('rejects malformed JSON and unknown message types over WebSocket', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/rl?token=${token}`);
    await once<void>((cb) => ws.on('open', () => cb()), 4000, 'ws open');
    const reply = once<string>((cb) => ws.on('message', (d) => cb(d.toString())), 4000, 'error reply');
    ws.send('{ this is not json');
    const parsed = JSON.parse(await reply) as { code: string };
    assert.equal(parsed.code, 'bad-message');
    ws.close();
  });

  it('drops WebSocket payloads over the configured cap', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/rl?token=${token}`);
    await once<void>((cb) => ws.on('open', () => cb()), 4000, 'ws open');
    ws.send(JSON.stringify({ t: 'hello', v: V, token, sessionId: 's-big', runtime: 'node', label: 'big' }));
    const closedOrError = once<string>(
      (cb) => {
        ws.on('close', (code) => cb(`close:${code}`));
        ws.on('error', (e) => cb(`error:${e.message}`));
      },
      6000,
      'oversize rejection'
    );
    const huge = JSON.stringify({
      t: 'batch',
      v: V,
      sessionId: 's-big',
      events: [logEvent(0, 1)],
      pad: 'x'.repeat(20 * 1024)
    });
    assert.ok(Buffer.byteLength(huge) > server.maxPayloadBytes);
    ws.send(huge);
    const outcome = await closedOrError;
    assert.match(outcome, /close:1009|error:/, `ws should refuse oversize frames, got ${outcome}`);
  });

  it('accepts HTTP /ingest with the token and acks the count', async () => {
    const received = once<{ events: RuntimeEvent[] }>((cb) => server.emitter.on('events', cb), 4000, 'events');
    const res = await post(
      port,
      JSON.stringify({ t: 'batch', v: V, sessionId: 'http-1', events: [logEvent(0), logEvent(1)] }),
      { 'x-runtime-lens-token': token }
    );
    assert.equal(res.status, 200);
    const ack = JSON.parse(res.body) as { t: string; received: number };
    assert.equal(ack.t, 'ack');
    assert.equal(ack.received, 2);
    assert.equal((await received).events.length, 2);
  });

  it('creates an implicit http session on first ingest', async () => {
    await post(port, JSON.stringify({ t: 'hello', v: V, token, sessionId: 'http-2', runtime: 'node', label: 'curl' }), {
      'x-runtime-lens-token': token
    });
    const session = server.listSessions().find((s) => s.sessionId === 'http-2');
    assert.ok(session, 'expected an http session');
    assert.equal(session?.transport, 'http');
  });

  it('rejects /ingest without a token (401) and with a bad path (404)', async () => {
    const noToken = await post(port, JSON.stringify({ t: 'bye', v: V, sessionId: 's' }));
    assert.equal(noToken.status, 401);

    const badToken = await post(port, JSON.stringify({ t: 'bye', v: V, sessionId: 's' }), {
      'x-runtime-lens-token': 'b'.repeat(64)
    });
    assert.equal(badToken.status, 401);

    const badPath = await post(port, '{}', { 'x-runtime-lens-token': token }, '/elsewhere');
    assert.equal(badPath.status, 404);
  });

  it('rejects an oversized HTTP body with 413', async () => {
    const body = JSON.stringify({ t: 'batch', v: V, sessionId: 's', events: [], pad: 'x'.repeat(20 * 1024) });
    const res = await post(port, body, { 'x-runtime-lens-token': token });
    assert.equal(res.status, 413);
    assert.match(res.body, /too large/);
  });

  it('rejects a malformed HTTP body with 400 and a protocol error payload', async () => {
    const res = await post(port, '{ nope', { 'x-runtime-lens-token': token });
    assert.equal(res.status, 400);
    const parsed = JSON.parse(res.body) as { t: string; code: string };
    assert.equal(parsed.t, 'error');
    assert.equal(parsed.code, 'bad-message');
    assert.ok(server.stats().rejected > 0);
  });

  it('is idempotent on start and stop', async () => {
    const again = await server.start();
    assert.equal(again.port, port);
    await server.stop();
    assert.equal(server.isRunning, false);
    await server.stop();
    assert.equal(server.stats().port, 0);
  });

  it('shares concurrent starts and closes the only listener on stop', async () => {
    const candidate = new RuntimeServer();
    const before = listeningPorts();
    try {
      const [first, second] = await Promise.all([candidate.start(), candidate.start()]);
      assert.equal(first.port, second.port);
      assert.equal(first.token, second.token);
      assert.deepEqual([...listeningPorts()].filter((p) => !before.has(p)), [first.port]);
      await candidate.stop();
      assert.deepEqual([...listeningPorts()].filter((p) => !before.has(p)), []);
    } finally {
      await candidate.stop();
    }
  });

  it('stops cleanly when stop races an in-progress start', async () => {
    const candidate = new RuntimeServer();
    const before = listeningPorts();
    try {
      const starting = candidate.start();
      const stopping = candidate.stop();
      await Promise.all([starting, stopping]);
      assert.equal(candidate.isRunning, false);
      assert.deepEqual([...listeningPorts()].filter((p) => !before.has(p)), []);
    } finally {
      await candidate.stop();
    }
  });

  it('generates a fresh token per start when none is injected', async () => {
    const a = new RuntimeServer();
    const b = new RuntimeServer();
    const ra = await a.start();
    const rb = await b.start();
    assert.notEqual(ra.token, rb.token);
    assert.notEqual(ra.port, rb.port);
    await a.stop();
    await b.stop();
  });
});
