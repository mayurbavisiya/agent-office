import { describe, it, expect, afterEach, vi } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { OfficeStore } from '../src/core/store.js';
import { startEventServer } from '../src/server/eventServer.js';

const SCRIPT = resolve('plugin/scripts/forward.sh');
const TOKEN = 'tok-fwd';
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

function freePort(): Promise<number> {
  return new Promise((res) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
  });
}

/** A home with ~/.agent-office/config.json and a tracker.pid naming `pid` (default: this live test process). */
function homeWith(config: object | null, pid: number | string | null = process.pid): string {
  const home = mkdtempSync(join(tmpdir(), 'ao-home-'));
  if (config) {
    mkdirSync(join(home, '.agent-office'));
    writeFileSync(join(home, '.agent-office', 'config.json'), JSON.stringify(config));
    if (pid !== null) writeFileSync(join(home, '.agent-office', 'tracker.pid'), String(pid));
  }
  return home;
}

/** A pid no process has: a child that already exited. */
async function deadPid(): Promise<number> {
  const p = spawn('true');
  await new Promise((r) => p.on('close', r));
  return p.pid!;
}

function run(home: string, stdin: string, env: Record<string, string> = {}) {
  return new Promise<{ code: number | null; out: string; err: string; ms: number }>((resolveRun, reject) => {
    const t0 = Date.now();
    const base = { ...process.env };
    delete base.AGENT_OFFICE_DIR;
    const p = spawn('sh', [SCRIPT], { env: { ...base, HOME: home, ...env } });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => resolveRun({ code, out, err, ms: Date.now() - t0 }));
    p.stdin.on('error', () => {});
    p.stdin.end(stdin);
  });
}

async function boot() {
  const store = new OfficeStore();
  const srv = await startEventServer({ port: await freePort(), token: TOKEN, store, staticDir: tmpdir() });
  closers.push(() => srv.close());
  return { store, port: Number(new URL(srv.url).port) };
}

const ev = (extra: object = {}) => ({ hook_event_name: 'SessionStart', session_id: 'S1', cwd: '/w/proj', source: 'startup', ...extra });

describe('forward.sh', () => {
  it('forwards stdin JSON with token header to running server', async () => {
    const { store, port } = await boot();
    const r = await run(homeWith({ port, token: TOKEN }), JSON.stringify(ev()));
    expect(r.code).toBe(0);
    expect(Object.keys(store.snapshot().sessions)).toContain('S1');
  });

  it('with a wrong token nothing is stored and it still exits 0 silently', async () => {
    const { store, port } = await boot();
    const r = await run(homeWith({ port, token: 'nope' }), JSON.stringify(ev()));
    expect(r).toMatchObject({ code: 0, out: '', err: '' });
    expect(Object.keys(store.snapshot().sessions)).toHaveLength(0);
  });

  it('with no server running, exits 0 in under 1500 ms, silently', async () => {
    const port = await freePort();
    const r = await run(homeWith({ port, token: TOKEN }), JSON.stringify(ev()));
    expect(r.code).toBe(0);
    expect(r.ms).toBeLessThan(1500);
    expect(r.out).toBe('');
    expect(r.err).toBe('');
  });

  it('with missing config file, exits 0 immediately and sends nothing', async () => {
    const { store } = await boot();
    const r = await run(homeWith(null), JSON.stringify(ev()));
    expect(r.code).toBe(0);
    expect(r.ms).toBeLessThan(1500);
    expect(r.out).toBe('');
    expect(r.err).toBe('');
    expect(Object.keys(store.snapshot().sessions)).toHaveLength(0);
  });

  it('with 300 KB stdin payload, forwards intact', async () => {
    const { store, port } = await boot();
    // blob first, session_id/cwd AFTER it: the session only exists with label 'tail-proj'
    // if the entire body arrived (the server parses the whole body before applying it)
    const body = JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', pad: 'x'.repeat(300 * 1024), session_id: 'BIG-1', cwd: '/w/tail-proj' });
    expect(body.length).toBeGreaterThan(300 * 1024);
    const r = await run(homeWith({ port, token: TOKEN }), body);
    expect(r).toMatchObject({ code: 0, out: '', err: '' });
    const sessions = store.snapshot().sessions;
    expect(Object.keys(sessions)).toEqual(['BIG-1']);
    expect(sessions['BIG-1'].label).toBe('tail-proj');
  });

  it('honours AGENT_OFFICE_DIR for the config location', async () => {
    const { store, port } = await boot();
    const dir = mkdtempSync(join(tmpdir(), 'ao-dir-'));
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ port, token: TOKEN }));
    writeFileSync(join(dir, 'tracker.pid'), String(process.pid));
    const r = await run(homeWith(null), JSON.stringify(ev()), { AGENT_OFFICE_DIR: dir });
    expect(r).toMatchObject({ code: 0, out: '', err: '' });
    expect(Object.keys(store.snapshot().sessions)).toContain('S1');
  });

  it('never puts the token on the curl command line', async () => {
    // a fake curl on PATH records its argv
    const bin = mkdtempSync(join(tmpdir(), 'ao-bin-'));
    const argv = join(bin, 'argv.txt');
    writeFileSync(join(bin, 'curl'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argv}'\ncat >/dev/null\nexit 0\n`);
    chmodSync(join(bin, 'curl'), 0o755);
    const r = await run(homeWith({ port: 1, token: 'secret-token-xyz' }), JSON.stringify(ev()), { PATH: `${bin}:${process.env.PATH}` });
    expect(r).toMatchObject({ code: 0, out: '', err: '' });
    expect(existsSync(argv)).toBe(true);
    const args = readFileSync(argv, 'utf8');
    expect(args).toContain('--max-time');
    expect(args).not.toContain('secret-token-xyz');
    // -q (skip ~/.curlrc) only works as the very first argument
    expect(args.split('\n')[0]).toBe('-q');
    expect(args).toContain('--noproxy\n*\n');
    expect(args).toContain('--max-redirs\n0\n');
  });

  it('sends nothing while no tracker runs: no pid file, a dead pid, or junk in it', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'ao-bin-'));
    const ran = join(bin, 'ran.txt');
    writeFileSync(join(bin, 'curl'), `#!/bin/sh\ntouch '${ran}'\ncat >/dev/null\nexit 0\n`);
    chmodSync(join(bin, 'curl'), 0o755);
    const env = { PATH: `${bin}:${process.env.PATH}` };
    for (const pid of [null, await deadPid(), '12; rm -rf /', '']) {
      const r = await run(homeWith({ port: 1, token: TOKEN }, pid), JSON.stringify(ev()), env);
      expect(r).toMatchObject({ code: 0, out: '', err: '' });
      expect(existsSync(ran)).toBe(false);
    }
  });

  it('goes straight to the tracker even with http_proxy / ALL_PROXY set', async () => {
    const { store, port } = await boot();
    const seen: string[] = [];
    const proxy = createServer((sock) => {
      seen.push('proxied');
      sock.destroy();
    });
    await new Promise<void>((res) => proxy.listen(0, '127.0.0.1', res));
    closers.push(() => new Promise<void>((res) => proxy.close(() => res())));
    const via = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const r = await run(homeWith({ port, token: TOKEN }), JSON.stringify(ev()), { http_proxy: via, HTTP_PROXY: via, ALL_PROXY: via, all_proxy: via });
    expect(r).toMatchObject({ code: 0, out: '', err: '' });
    expect(seen).toEqual([]);
    expect(Object.keys(store.snapshot().sessions)).toContain('S1');
  });

  it('uses the tracker socket when there is one, and never the TCP port then', async () => {
    const home = mkdtempSync('/tmp/ao-h-'); // short: Unix socket paths are limited to about 100 bytes
    mkdirSync(join(home, '.agent-office'));
    const sock = join(home, '.agent-office', 'tracker.sock');
    const store = new OfficeStore();
    const tcpPort = await freePort();
    const srv = await startEventServer({ port: tcpPort, token: TOKEN, store, staticDir: tmpdir(), socketPath: sock });
    closers.push(() => srv.close());
    await vi.waitFor(() => expect(existsSync(sock)).toBe(true));
    // the config names a port where a stranger listens: with a socket file it must get nothing
    const hits: string[] = [];
    const squatter = createServer((s) => {
      hits.push('hit');
      s.destroy();
    });
    await new Promise<void>((res) => squatter.listen(0, '127.0.0.1', res));
    closers.push(() => new Promise<void>((res) => squatter.close(() => res())));
    const port = (squatter.address() as { port: number }).port;
    writeFileSync(join(home, '.agent-office', 'config.json'), JSON.stringify({ port, token: TOKEN }));
    writeFileSync(join(home, '.agent-office', 'tracker.pid'), String(process.pid));
    const r = await run(home, JSON.stringify(ev()));
    expect(r).toMatchObject({ code: 0, out: '', err: '' });
    expect(Object.keys(store.snapshot().sessions)).toContain('S1');
    expect(hits).toEqual([]);

    // a stale socket file (tracker crashed) with a stale-but-live pid: still nothing to the port
    await srv.close();
    closers.shift();
    const crashed = spawn(process.execPath, ['-e', "require('net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))", sock]);
    await new Promise((res) => crashed.on('close', res));
    expect(existsSync(sock)).toBe(true);
    const r2 = await run(home, JSON.stringify(ev({ session_id: 'S2' })));
    expect(r2).toMatchObject({ code: 0, out: '', err: '' });
    expect(hits).toEqual([]);
  });

  it('ignores a ~/.curlrc (which could add a proxy or another host)', async () => {
    const { store, port } = await boot();
    const home = homeWith({ port, token: TOKEN });
    writeFileSync(join(home, '.curlrc'), 'proxy = "http://127.0.0.1:1"\n');
    const r = await run(home, JSON.stringify(ev()));
    expect(r).toMatchObject({ code: 0, out: '', err: '' });
    expect(Object.keys(store.snapshot().sessions)).toContain('S1');
  });

  it('with a server that accepts but never responds, exits 0 within the curl timeout', async () => {
    const socks: Array<{ destroy(): void }> = [];
    const hung = createServer((sock) => { socks.push(sock); });
    await new Promise<void>((res) => hung.listen(0, '127.0.0.1', res));
    closers.push(() => new Promise<void>((res) => { hung.close(() => res()); socks.forEach((k) => k.destroy()); }));
    const port = (hung.address() as { port: number }).port;
    const r = await run(homeWith({ port, token: TOKEN }), JSON.stringify(ev()));
    expect(r).toMatchObject({ code: 0, out: '', err: '' });
    expect(r.ms).toBeLessThan(2500);
  });
});
