import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {createGateway} from './gateway.mjs';

/**
 * `/pal-control/*` 与网关的相对位置测试。
 *
 * 这条测的是「远程重启」的承重假设：**DSH 已经死了，重启入口还得能用**。
 * 如果把控制面放到 `target()` 之后，这里会得到 503 —— 用户在最需要重启的时刻
 * 反而拿不到重启，功能等于不存在。同时确认两件事没被顺手改坏：
 *   - 业务请求在 DSH 不在时仍然是 503（不是被控制面「接管」了）；
 *   - 控制面照样过 Host 白名单（frp 会原样透传客户端 Host，不能给伪造 Host 开后门）。
 */
const publicOrigin = 'https://gateway.example.test:18443';

function request(port, path, {headers = {}, method = 'GET'} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {host: '127.0.0.1', port, path, method, headers: {host: 'gateway.example.test:18443', ...headers}},
      res => {
        const parts = [];
        res.on('data', part => parts.push(part));
        res.on('error', reject);
        res.on('end', () => resolve({status: res.statusCode, body: Buffer.concat(parts).toString('utf8')}));
      },
    );
    req.setTimeout(3000, () => req.destroy(Error('fixture request timed out')));
    req.on('error', reject);
    req.end();
  });
}

test('control plane survives a dead DSH but still enforces the Host allowlist', async () => {
  const calls = [];
  const control = {
    claims: path => path === '/pal-control' || path.startsWith('/pal-control/'),
    handle: async (req, res, path) => {
      calls.push({path, host: req.headers.host});
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(JSON.stringify({ok: true, path}));
    },
  };
  const backend = http.createServer((req, res) => {
    res.writeHead(200);
    res.end('upstream');
  });
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  // target 初始就是 null：模拟「DSH 已经挂掉」这个控制面存在的唯一理由。
  const gateway = createGateway({
    publicOrigin,
    getTargetPort: () => null,
    getControlService: () => control,
  });
  await gateway.listen(0);
  const port = gateway.server.address().port;
  try {
    // 1) DSH 不在：控制面照样可达
    const alive = await request(port, '/pal-control/status');
    assert.equal(alive.status, 200);
    assert.deepEqual(JSON.parse(alive.body), {ok: true, path: '/pal-control/status'});
    assert.equal(calls.at(-1).host, 'gateway.example.test:18443');

    // 2) 业务请求该 503 还是 503：没有顺带把 DSH 不在时的兜底改坏
    const business = await request(port, '/remote/api/session/list', {method: 'POST'});
    assert.equal(business.status, 503);

    // 3) 伪造 Host 进不来：控制面也必须过白名单
    const forged = await request(port, '/pal-control/status', {headers: {host: 'evil.example.test'}});
    assert.equal(forged.status, 403);
    assert.equal(calls.length, 1);
  } finally {
    await gateway.close();
    await new Promise(resolve => backend.close(resolve));
  }
});
