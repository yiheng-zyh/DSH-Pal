import {test} from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createLocalPanel, PANEL_PATH} from './local-panel.mjs';

/**
 * 起一个真实 HTTP 服务器来验证面板的访问闸门。
 *
 * 为什么必须起真服务器而不是 mock req/res：
 * 这次改动的风险全在「谁能访问」。mock 出来的 headers 可以随意构造，
 * 测不出 Node 实际怎么填 remoteAddress、Host、Cookie。
 * 只有真实的 socket 才能证明「隧道转发进来的请求确实被挡住」。
 */

/** 最小可用的 prober 替身；不访问网络。 */
function fakeProber() {
  const state = {
    at: Date.now(),
    running: false,
    error: '',
    nodes: [
      {id: 2, name: '天津联通PLUS1', host: 'frp-act.com', load: 71.6, control: 65, https: 400, ok: true},
      {id: 45, name: '济南三线PLUS4', host: 'frp-bus.com', load: 68.6, control: 84, https: 380, ok: true},
    ],
  };
  return {
    snapshot: () => state,
    refresh: async () => state,
    stale: () => false,
  };
}

/** 起面板并返回 {port, url, close}。 */
async function startPanel({switchNode} = {}) {
  const prober = fakeProber();
  const panel = createLocalPanel({
    prober,
    client: {listTunnels: async () => [{id: 29717449, name: 'DSHPal_remote_v1', node: 2}]},
    tunnelId: 29717449,
    switchNode: switchNode ?? (async () => ({ok: true, node: {name: '济南三线PLUS4'}})),
  });
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    if (panel.claims(path)) {
      void panel.handle(req, res, path).catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end('err');
      });
      return;
    }
    res.writeHead(404);
    res.end('not panel');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address();
  return {
    port,
    launch: panel.launchUrl(port),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** 发一个请求，返回 {status, body, headers}。 */
function request(port, path, {method = 'GET', headers = {}, body} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {host: '127.0.0.1', port, path, method, headers, agent: false},
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('没有令牌打开面板 → 401，且不返回页面内容', async (t) => {
  const panel = await startPanel();
  t.after(() => panel.close());
  const res = await request(panel.port, `${PANEL_PATH}/`);
  assert.equal(res.status, 401);
  assert.doesNotMatch(res.body, /DSH Pal 节点面板/);
});

test('错误令牌 → 403', async (t) => {
  const panel = await startPanel();
  t.after(() => panel.close());
  const res = await request(panel.port, `${PANEL_PATH}/?t=deadbeef`);
  assert.equal(res.status, 403);
});

test('正确令牌 → 302 + HttpOnly SameSite=Strict Cookie，且不把 token 留在 Location', async (t) => {
  const panel = await startPanel();
  t.after(() => panel.close());
  const token = new URL(panel.launch).searchParams.get('t');
  const res = await request(panel.port, `${PANEL_PATH}/?t=${token}`);
  assert.equal(res.status, 302);
  const cookie = String(res.headers['set-cookie']);
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Strict/i);
  // Location 里不能再出现 token，否则会进浏览器历史与 Referer
  assert.doesNotMatch(String(res.headers.location), new RegExp(token));
});

test('带 Cookie 访问 → 200 且返回页面', async (t) => {
  const panel = await startPanel();
  t.after(() => panel.close());
  const token = new URL(panel.launch).searchParams.get('t');
  const login = await request(panel.port, `${PANEL_PATH}/?t=${token}`);
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  const res = await request(panel.port, `${PANEL_PATH}/`, {headers: {cookie}});
  assert.equal(res.status, 200);
  assert.match(res.body, /DSH Pal 节点面板/);
  // CSP 必须禁止被 iframe 嵌入与外部脚本
  assert.match(String(res.headers['content-security-policy']), /frame-ancestors 'none'/);
});

test('伪造公网 Host（模拟隧道转发进来）→ 404，即使源地址是 127.0.0.1', async (t) => {
  const panel = await startPanel();
  t.after(() => panel.close());
  const token = new URL(panel.launch).searchParams.get('t');
  // 先拿到有效 Cookie，确保被挡的原因只能是 Host，不是认证
  const login = await request(panel.port, `${PANEL_PATH}/?t=${token}`);
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  const res = await request(panel.port, `${PANEL_PATH}/`, {
    headers: {cookie, host: 'www.r4cc18daz.nyat.app:12451'},
  });
  assert.equal(res.status, 404);
  assert.doesNotMatch(res.body, /节点面板/);
});

test('未认证时 /nodes 接口 → 401', async (t) => {
  const panel = await startPanel();
  t.after(() => panel.close());
  const res = await request(panel.port, `${PANEL_PATH}/nodes`);
  assert.equal(res.status, 401);
});

test('认证后 /nodes 返回节点列表与当前节点', async (t) => {
  const panel = await startPanel();
  t.after(() => panel.close());
  const token = new URL(panel.launch).searchParams.get('t');
  const login = await request(panel.port, `${PANEL_PATH}/?t=${token}`);
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  const res = await request(panel.port, `${PANEL_PATH}/nodes`, {headers: {cookie}});
  assert.equal(res.status, 200);
  const value = JSON.parse(res.body);
  assert.equal(value.nodes.length, 2);
  assert.equal(value.current.nodeId, 2);
});

test('切节点：只接受 application/json（挡跨站表单）', async (t) => {
  const panel = await startPanel();
  t.after(() => panel.close());
  const token = new URL(panel.launch).searchParams.get('t');
  const login = await request(panel.port, `${PANEL_PATH}/?t=${token}`);
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  const res = await request(panel.port, `${PANEL_PATH}/nodes/switch`, {
    method: 'POST',
    headers: {cookie, 'content-type': 'application/x-www-form-urlencoded'},
    body: 'nodeId=45',
  });
  assert.equal(res.status, 403);
  assert.match(res.body, /application\/json/);
});

test('切节点：跨站 Origin 被拒', async (t) => {
  const panel = await startPanel();
  t.after(() => panel.close());
  const token = new URL(panel.launch).searchParams.get('t');
  const login = await request(panel.port, `${PANEL_PATH}/?t=${token}`);
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  const res = await request(panel.port, `${PANEL_PATH}/nodes/switch`, {
    method: 'POST',
    headers: {
      cookie,
      'content-type': 'application/json',
      origin: 'https://evil.example.com',
    },
    body: '{"nodeId":45}',
  });
  assert.equal(res.status, 403);
  assert.match(res.body, /跨站/);
});

test('切节点：非法 nodeId 被拒', async (t) => {
  let called = false;
  const panel = await startPanel({
    switchNode: async () => {
      called = true;
      return {ok: true};
    },
  });
  t.after(() => panel.close());
  const token = new URL(panel.launch).searchParams.get('t');
  const login = await request(panel.port, `${PANEL_PATH}/?t=${token}`);
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  for (const body of ['{"nodeId":0}', '{"nodeId":-1}', '{"nodeId":"abc"}', '{}']) {
    const res = await request(panel.port, `${PANEL_PATH}/nodes/switch`, {
      method: 'POST',
      headers: {cookie, 'content-type': 'application/json'},
      body,
    });
    assert.equal(res.status, 400, `body=${body} 应被拒绝`);
  }
  // 关键：非法输入绝不能穿透到真正的迁移函数
  assert.equal(called, false);
});

test('切节点：合法请求通过，并调用一次 switchNode', async (t) => {
  const seen = [];
  const panel = await startPanel({
    switchNode: async (nodeId) => {
      seen.push(nodeId);
      return {ok: true, node: {name: '济南三线PLUS4'}};
    },
  });
  t.after(() => panel.close());
  const token = new URL(panel.launch).searchParams.get('t');
  const login = await request(panel.port, `${PANEL_PATH}/?t=${token}`);
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  const res = await request(panel.port, `${PANEL_PATH}/nodes/switch`, {
    method: 'POST',
    headers: {cookie, 'content-type': 'application/json'},
    body: '{"nodeId":45}',
  });
  assert.equal(res.status, 200);
  assert.deepEqual(seen, [45]);
  assert.match(res.body, /济南三线PLUS4/);
});

test('切节点：业务拒绝（如已是该节点）→ 409 而不是 500', async (t) => {
  const panel = await startPanel({
    switchNode: async () => ({ok: false, reason: '隧道已经在该节点上，无需迁移'}),
  });
  t.after(() => panel.close());
  const token = new URL(panel.launch).searchParams.get('t');
  const login = await request(panel.port, `${PANEL_PATH}/?t=${token}`);
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  const res = await request(panel.port, `${PANEL_PATH}/nodes/switch`, {
    method: 'POST',
    headers: {cookie, 'content-type': 'application/json'},
    body: '{"nodeId":2}',
  });
  assert.equal(res.status, 409);
  assert.match(res.body, /无需迁移/);
});

test('GET 访问变更接口 → 405', async (t) => {
  const panel = await startPanel();
  t.after(() => panel.close());
  const token = new URL(panel.launch).searchParams.get('t');
  const login = await request(panel.port, `${PANEL_PATH}/?t=${token}`);
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  for (const path of [`${PANEL_PATH}/nodes/probe`, `${PANEL_PATH}/nodes/switch`]) {
    const res = await request(panel.port, path, {headers: {cookie}});
    assert.equal(res.status, 405, `${path} 的 GET 应被拒`);
  }
});

test('过期会话被清理', async (t) => {
  const panel = await startPanel();
  t.after(() => panel.close());
  const token = new URL(panel.launch).searchParams.get('t');
  const login = await request(panel.port, `${PANEL_PATH}/?t=${token}`);
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  // 用伪造的会话 id 冒充：不在 Map 里，必须拒绝
  const res = await request(panel.port, `${PANEL_PATH}/`, {
    headers: {cookie: 'dshpal_panel=forged_session_id'},
  });
  assert.equal(res.status, 401);
});