import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  median,
  rankNodes,
  validateSwitch,
  probeNodes,
  probeNode,
  tcpHandshake,
  parseOperator,
} from './nodes.mjs';

// 这些用例全部**不访问外网、不请求樱花 API**。
// 迁移是真实的 provider 变更，任何会 POST 的路径都必须挡在测试之外。
// 需要连网的那几条用的是保留地址 192.0.2.0/24（RFC 5737，保证不可达）。

test('parseOperator 识别单线运营商', () => {
  assert.equal(parseOperator('天津联通PLUS1').kind, 'unicom');
  assert.equal(parseOperator('长沙电信PLUS2').kind, 'telecom');
  assert.equal(parseOperator('成都移动2').kind, 'mobile');
  assert.equal(parseOperator('浙江移动PLUS1').kind, 'mobile');
});

test('parseOperator 把三线与多线都归为 multi', () => {
  // 对我们的判断而言两者等价：都不是单线，都接了多个运营商。
  assert.equal(parseOperator('济南三线PLUS4').kind, 'multi');
  assert.equal(parseOperator('江苏镇江多线PLUS-扩容1').kind, 'multi');
  assert.equal(parseOperator('三线').label, '三线');
  assert.equal(parseOperator('多线').label, '多线');
});

test('parseOperator 认不出的名字降级为 unknown 而不抛错', () => {
  assert.equal(parseOperator('').kind, 'unknown');
  assert.equal(parseOperator('随便一个节点').kind, 'unknown');
  assert.equal(parseOperator(null).kind, 'unknown');
  assert.equal(parseOperator(undefined).kind, 'unknown');
});

test('parseOperator 同时含多个运营商名时归为 multi 并列出全部', () => {
  const value = parseOperator('电信联通双线');
  assert.equal(value.kind, 'multi');
  assert.deepEqual(value.carriers.sort(), ['电信', '联通'].sort());
});

test('median 忽略失败样本并抗单次超时', () => {
  assert.equal(median([100, 120, 110]), 110);
  assert.equal(median([100, null, 120, null]), 110);
  // 一次 3000ms 超时不能把结论拖成「很慢」
  assert.equal(median([80, 90, 3000]), 90);
  assert.equal(median([null, null]), null);
  assert.equal(median([]), null);
});

test('median 偶数个样本取中间两数均值', () => {
  assert.equal(median([100, 200]), 150);
});

test('rankNodes 把连不上控制端口的节点排到最后', () => {
  const ranked = rankNodes([
    {id: 1, ok: false, control: 10, operator: 'multi', load: 10},
    {id: 2, ok: true, control: 300, operator: 'unicom', load: 50},
  ]);
  assert.deepEqual(ranked.map((n) => n.id), [2, 1]);
});

test('rankNodes 让三线/多线优先于单线（即使单线延迟更低）', () => {
  // 这是这次改动的核心判断：电脑测的延迟对手机没有预测力，
  // 运营商类型更有判别力，所以 multi 必须排在延迟之前。
  const ranked = rankNodes([
    {id: 1, ok: true, control: 40, operator: 'unicom', load: 20},
    {id: 2, ok: true, control: 200, operator: 'multi', load: 20},
  ]);
  assert.deepEqual(ranked.map((n) => n.id), [2, 1]);
});

test('rankNodes 同为多线时按控制端口延迟排序', () => {
  const ranked = rankNodes([
    {id: 1, ok: true, control: 120, operator: 'multi', load: 20},
    {id: 2, ok: true, control: 80, operator: 'multi', load: 20},
  ]);
  assert.deepEqual(ranked.map((n) => n.id), [2, 1]);
});

test('rankNodes 同延迟同类型时负载低的排前面', () => {
  const ranked = rankNodes([
    {id: 1, ok: true, control: 100, operator: 'multi', load: 90},
    {id: 2, ok: true, control: 100, operator: 'multi', load: 12},
  ]);
  assert.deepEqual(ranked.map((n) => n.id), [2, 1]);
});

test('rankNodes 不改原数组', () => {
  const input = [
    {id: 1, ok: false, control: null, operator: 'unknown', load: null},
    {id: 2, ok: true, control: 50, operator: 'multi', load: 1},
  ];
  const copy = JSON.parse(JSON.stringify(input));
  rankNodes(input);
  assert.deepEqual(input, copy);
});

test('validateSwitch 拒绝不存在的隧道', () => {
  const result = validateSwitch({
    tunnelId: 999,
    nodeId: 2,
    tunnels: [{id: 111, name: 'DSHPal_remote_v1', node: 2}],
    nodes: [{id: 2, name: '天津联通PLUS1'}],
    ownedName: 'DSHPal_remote_v1',
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, /不在本账号/);
});

test('validateSwitch 拒绝迁移别人的隧道', () => {
  const result = validateSwitch({
    tunnelId: 111,
    nodeId: 45,
    tunnels: [{id: 111, name: 'someone_else', node: 2}],
    nodes: [{id: 45, name: '济南三线PLUS4'}],
    ownedName: 'DSHPal_remote_v1',
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, /不是本工具的/);
});

test('validateSwitch 拒绝迁到付费/不可用节点', () => {
  const result = validateSwitch({
    tunnelId: 111,
    nodeId: 777,
    tunnels: [{id: 111, name: 'DSHPal_remote_v1', node: 2}],
    nodes: [{id: 45, name: '济南三线PLUS4'}],
    ownedName: 'DSHPal_remote_v1',
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, /免费国内节点/);
});

test('validateSwitch 拒绝迁到当前已所在的节点（重复迁移）', () => {
  const result = validateSwitch({
    tunnelId: 111,
    nodeId: 2,
    tunnels: [{id: 111, name: 'DSHPal_remote_v1', node: 2}],
    nodes: [{id: 2, name: '天津联通PLUS1'}],
    ownedName: 'DSHPal_remote_v1',
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, /无需迁移/);
});

test('validateSwitch 放行合法迁移', () => {
  const result = validateSwitch({
    tunnelId: 111,
    nodeId: 45,
    tunnels: [{id: 111, name: 'DSHPal_remote_v1', node: 2}],
    nodes: [{id: 45, name: '济南三线PLUS4'}],
    ownedName: 'DSHPal_remote_v1',
  });
  assert.equal(result.ok, true);
});

test('tcpHandshake 对无法连接的端口返回 null 而不是抛错', async () => {
  const value = await tcpHandshake('192.0.2.1', 9, 300);
  assert.equal(value, null);
});

test('probeNode 对不可达节点返回 ok=false 并带上运营商信息', async () => {
  const result = await probeNode({id: 9, name: '济南三线PLUS4', host: '192.0.2.1', load: 50}, {samples: 1});
  assert.equal(result.ok, false);
  assert.equal(result.control, null);
  assert.equal(result.operator, 'multi');
  assert.equal(result.id, 9);
  // 关键：不再有 https 字段去测候选节点的 12451（那是别人的隧道）
  assert.equal(result.https, undefined);
});

test('probeNodes 保持传入顺序，不因并发而乱序', async () => {
  const results = await probeNodes(
    [
      {id: 3, name: 'c', host: '192.0.2.1'},
      {id: 1, name: 'a', host: '192.0.2.2'},
      {id: 2, name: 'b', host: '192.0.2.3'},
    ],
    {concurrency: 3, samples: 1},
  );
  assert.deepEqual(results.map((item) => item.id), [3, 1, 2]);
  assert.ok(results.every((item) => item.ok === false));
});

test('probeNodes 空列表不发请求也不抛错', async () => {
  const results = await probeNodes([], {samples: 1});
  assert.deepEqual(results, []);
});