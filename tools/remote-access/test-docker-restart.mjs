import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {createDockerIo,dockerRequest,safeContainerName} from './docker-restart.mjs';
import {createRestartService} from './restart-service.mjs';

/**
 * 容器模式的重启（NAS / Linux 上的真实形态）。
 *
 * 全部跑在**假 Docker socket** 上：一个 unix socket 服务器就够了，不需要真的 Docker、
 * 也不碰任何真实容器。这样「停 → 启 → 等 Running → 探端口」这条链路可以被反复验证。
 */

/** 假 Engine API：只实现我们真正用到的三个端点。 */
async function fakeDocker({running = true} = {}) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pal-docker-'));
  const events = [];
  const state = {running};
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const name = decodeURIComponent(url.pathname.split('/')[2] ?? '');
    if (url.pathname === `/containers/${name}/json` && req.method === 'GET') {
      if (name !== 'fixture-dsh') {
        res.writeHead(404);
        res.end(JSON.stringify({message: 'no such container'}));
        return;
      }
      const body = JSON.stringify({
        Id: 'abcdef0123456789abcdef0123456789',
        Name: '/fixture-dsh',
        Config: {Image: 'deepseek-harness:latest'},
        State: {Running: state.running},
        Path: '/bin/sh',
        Args: ['-c', 'sleep 1'],
      });
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(body);
      return;
    }
    if (url.pathname === `/containers/${name}/stop` && req.method === 'POST') {
      events.push('stop');
      state.running = false;
      res.writeHead(204);
      res.end();
      return;
    }
    if (url.pathname === `/containers/${name}/start` && req.method === 'POST') {
      events.push('start');
      state.running = true;
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  return {
    port,
    // 生产用 unix socket；测试用回环 TCP（Windows 上不能 listen 文件路径当 unix socket）
    connection: {host: '127.0.0.1', port},
    tempDir,
    events,
    state,
    close: () => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections?.();
    }),
  };
}

/** 假 DSH：只回一个需要鉴权的 RPC，用来放行重启请求。 */
async function fakeDsh() {
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/remote/api/session/list') {
      req.resume();
      req.on('end', () => {
        const ok = String(req.headers.cookie || '').includes('dsh_pair=good');
        const body = JSON.stringify(ok ? {result: {ok: true, value: {items: []}}} : {ok: false});
        res.writeHead(ok ? 200 : 401, {'content-type': 'application/json', 'content-length': Buffer.byteLength(body)});
        res.end(body);
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const listener = server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  void listener;
  return {server, port: server.address().port};
}

function call(port, {method = 'GET', path: target = '', headers = {}} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: target, method, headers}, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({status: res.statusCode, body: Buffer.concat(chunks).toString('utf8')}));
    });
    req.on('error', reject);
    req.end();
  });
}

function waitEvents(port, runId, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const events = [];
    const req = http.request({host: '127.0.0.1', port, path: `/pal-control/events?run=${runId}`}, res => {
      if (res.statusCode !== 200) { reject(Error(`events http ${res.statusCode}`)); return; }
      let buffer = '';
      res.on('data', chunk => {
        buffer += chunk.toString('utf8');
        let index;
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const data = frame.split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join('');
          if (!data) continue;
          const parsed = JSON.parse(data);
          events.push(parsed);
          if (parsed.phase === 'done' || parsed.phase === 'failed') { res.destroy(); resolve(events); return; }
        }
      });
      res.on('error', () => {});
    });
    req.on('error', reject);
    setTimeout(() => { req.destroy(); resolve(events); }, timeoutMs).unref();
    req.end();
  });
}

test('容器名做白名单校验，避免拼出奇怪的请求路径', () => {
  assert.equal(safeContainerName(' deepseek-harness '), 'deepseek-harness');
  assert.equal(safeContainerName('dsh_pal.frpc-1'), 'dsh_pal.frpc-1');
  assert.throws(() => safeContainerName(''));
  assert.throws(() => safeContainerName('../etc/passwd'));
  assert.throws(() => safeContainerName('a b'));
});

test('Engine API 缺席时报错而不是假装成功', async () => {
  // 用「没人监听的回环端口」代表 Engine API 不可用：跨平台稳定（unix socket 路径在
  // Windows 上不是文件，行为取决于 Node 版本，不适合当断言基准）。
  const dead = {host: '127.0.0.1', port: 1};
  const io = createDockerIo({...dead, container: 'fixture-dsh'});
  await assert.rejects(() => io.list());
  await assert.rejects(() => dockerRequest(dead, {path: '/version'}));
});

test('docker io：list 只认 Running，stop/start 打到正确的端点', async () => {
  const docker = await fakeDocker({running: true});
  try {
    const io = createDockerIo({...docker.connection, container: 'fixture-dsh'});
    const before = await io.list();
    assert.equal(before.length, 1);
    assert.equal(before[0].name, 'fixture-dsh');
    assert.equal(before[0].exe, 'deepseek-harness:latest');

    await io.terminate();
    assert.equal((await io.list()).length, 0, '停掉之后 list 必须为空');
    assert.equal(await io.waitRunning(1500), false);

    await io.launch();
    assert.equal(await io.waitRunning(3000), true);
    assert.deepEqual(docker.events, ['stop', 'start']);

    // 未知容器：404 当成不存在，而不是崩掉
    const other = createDockerIo({...docker.connection, container: 'nope'});
    assert.deepEqual(await other.list(), []);
  } finally {
    await docker.close();
  }
});

test('容器模式端到端：停容器 → 启容器 → 探到端口 → done', async () => {
  const docker = await fakeDocker({running: true});
  const dsh = await fakeDsh();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pal-restart-docker-'));
  let portProbes = 0;
  const service = createRestartService({
    directory,
    getTargetPort: () => dsh.port,
    // 第一次探测「端口不在」，之后就当成起来了：模拟容器启动后 DSH 才开始监听。
    findDshPort: async () => (++portProbes > 2 ? 54321 : null),
    mode: 'docker',
    container: 'fixture-dsh',
    docker: docker.connection,
    log: () => {},
  });
  const control = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    assert.equal(service.claims(pathname), true);
    void service.handle(req, res, pathname);
  });
  control.listen(0, '127.0.0.1');
  await once(control, 'listening');
  try {
    const port = control.address().port;
    const accepted = await call(port, {method: 'POST', path: '/pal-control/restart', headers: {cookie: 'dsh_pair=good'}});
    assert.equal(accepted.status, 202);
    const {runId} = JSON.parse(accepted.body);
    const events = await waitEvents(port, runId);
    const phases = events.map(event => event.phase);
    assert.equal(phases[0], 'accepted');
    assert.equal(phases.at(-1), 'done');
    for (const expected of ['stopping', 'stopped', 'launching', 'ready']) {
      assert.ok(phases.includes(expected), `缺少阶段 ${expected}`);
    }
    // 顺序必须是「先停后启」，否则等于什么都没做
    assert.deepEqual(docker.events, ['stop', 'start']);
    assert.equal(service.snapshot().mode, 'docker');
  } finally {
    await new Promise(resolve => { control.close(resolve); control.closeAllConnections?.(); });
    await docker.close();
    dsh.server.close();
    await fs.rm(directory, {recursive: true, force: true});
  }
});

test('容器模式缺容器名时直接拒绝启动，而不是运行期才炸', () => {
  assert.throws(
    () => createRestartService({directory: os.tmpdir(), getTargetPort: () => null, findDshPort: async () => null, mode: 'docker', container: ''}),
    /容器名/,
  );
});
