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
  inferHomeCarrier,
  estimateCarrierQuality,
  CARRIER_ANCHORS,
} from './nodes.mjs';

// 全部离线可跑：不访问外网、不请求樱花 API、不执行 ping。
// 需要连网的路径（ICMP 基准、ASN 查询）只验证「失败时返回 null 而不抛错」。

test('parseOperator 识别单线运营商', () => {
  assert.equal(parseOperator('天津联通PLUS1').kind, 'unicom');
  assert.equal(parseOperator('长沙电信PLUS2').kind, 'telecom');
  assert.equal(parseOperator('成都移动2').kind, 'mobile');
});

test('parseOperator 把三线与多线都归为 multi', () => {
  assert.equal(parseOperator('济南三线PLUS4').kind, 'multi');
  assert.equal(parseOperator('江苏镇江多线PLUS-扩容1').kind, 'multi');
});

test('parseOperator 认不出的名字降级为 unknown', () => {
  assert.equal(parseOperator('').kind, 'unknown');
  assert.equal(parseOperator(null).kind, 'unknown');
});

// ---------- inferHomeCarrier：这次改动的核心判断 ----------

test('inferHomeCarrier 让「三线/多线」压过 ASN（关键用例）', () => {
  // 实测踩过的坑：长沙三线PLUS6 的入口 IP 是 AS4837 联通，
  // 早先让 ASN 无条件优先，它被判成单线联通，三网推算全变成跨网 54ms，
  // 三线的意义被完全抹掉。节点名里的「三线」必须优先。
  const result = inferHomeCarrier({
    name: '长沙三线PLUS6',
    asnOrg: 'CHINA UNICOM China169 Backbone',
  });
  assert.equal(result.home, 'multi');
  assert.equal(result.evidence, 'name');
});

test('inferHomeCarrier 对单线节点用 ASN 交叉确认', () => {
  const matched = inferHomeCarrier({name: '天津联通PLUS1', asnOrg: 'CHINA UNICOM China169 Backbone'});
  assert.equal(matched.home, 'unicom');
  assert.equal(matched.evidence, 'name+ASN');
});

test('inferHomeCarrier 名字与 ASN 冲突时信 ASN 并标注', () => {
  // 节点名可能写错或过时，IP 注册信息更硬。
  const result = inferHomeCarrier({name: '某某联通节点', asnOrg: 'CHINANET Backbone'});
  assert.equal(result.home, 'telecom');
  assert.equal(result.evidence, 'ASN(conflict)');
});

test('inferHomeCarrier 名字没写运营商时用 ASN 兜底', () => {
  const result = inferHomeCarrier({name: '某个节点', asnOrg: 'CMNET Guangdong'});
  assert.equal(result.home, 'mobile');
  assert.equal(result.evidence, 'ASN');
});

test('inferHomeCarrier 两者都判断不出时返回 unknown', () => {
  const result = inferHomeCarrier({name: '随便', asnOrg: null});
  assert.equal(result.home, 'unknown');
  assert.equal(result.evidence, 'none');
});

// ---------- estimateCarrierQuality：推算规则 ----------

const ANCHORS = {telecom: 27, unicom: 22, mobile: 28};

test('多线节点三网都接近基准（体现三线的价值）', () => {
  const value = estimateCarrierQuality({home: 'multi'}, ANCHORS);
  assert.ok(value.telecom < 45, `电信 ${value.telecom} 应接近基准`);
  assert.ok(value.unicom < 45, `联通 ${value.unicom} 应接近基准`);
  assert.ok(value.mobile < 45, `移动 ${value.mobile} 应接近基准`);
  assert.equal(value.confidence.telecom, 'good');
  const spread = Math.max(value.telecom, value.unicom, value.mobile) -
    Math.min(value.telecom, value.unicom, value.mobile);
  assert.ok(spread <= 10, `三网差距 ${spread}ms 应很小`);
});

test('多线节点不受「从联通看很远」影响（关键用例）', () => {
  // 实测踩到的坑：早先把 control 掺进多线推算，
  // 结果三线算 47ms 竟比单线联通的 43ms 还差 —— 与三线本质相反。
  // 多线的价值就是不挑运营商，所以不能因为联通侧远就被算差。
  const near = estimateCarrierQuality({home: 'multi', control: 60}, ANCHORS);
  const far = estimateCarrierQuality({home: 'multi', control: 200}, ANCHORS);
  assert.deepEqual(near, far, '多线节点推算不应随 control 变化');
});

test('多线节点全面优于单线联通（走电信/移动的场景）', () => {
  const multi = estimateCarrierQuality({home: 'multi'}, ANCHORS);
  const unicomOnly = estimateCarrierQuality({home: 'unicom', control: 70}, ANCHORS);
  assert.ok(
    multi.telecom < unicomOnly.telecom,
    `多线电信 ${multi.telecom} 应优于单线联通 ${unicomOnly.telecom}`,
  );
  assert.ok(
    multi.mobile < unicomOnly.mobile,
    `多线移动 ${multi.mobile} 应优于单线联通 ${unicomOnly.mobile}`,
  );
});

test('单线节点：control 越大，跨网推算越差（体现距离相关性）', () => {
  const near = estimateCarrierQuality({home: 'unicom', control: 50}, ANCHORS);
  const far = estimateCarrierQuality({home: 'unicom', control: 150}, ANCHORS);
  assert.ok(far.telecom > near.telecom, '远处节点的电信推算应更差');
  assert.ok(far.unicom >= near.unicom);
});

test('单线联通节点：联通最优，电信/移动明显更差（跨网）', () => {
  const value = estimateCarrierQuality({home: 'unicom'}, ANCHORS);
  assert.equal(value.unicom, ANCHORS.unicom, '联通应是同网基准值');
  assert.ok(value.telecom > value.unicom, '电信应比联通差');
  assert.ok(value.mobile > value.unicom, '移动应比联通差');
  assert.equal(value.confidence.unicom, 'good');
  assert.equal(value.confidence.telecom, 'poor');
});

test('单线移动节点：移动最优（广电流量走移动时该选它）', () => {
  const value = estimateCarrierQuality({home: 'mobile'}, ANCHORS);
  assert.equal(value.mobile, ANCHORS.mobile);
  assert.ok(value.unicom > value.mobile);
  assert.ok(value.telecom > value.mobile);
});

test('多线节点全面优于单线节点（跨网场景）', () => {
  const multi = estimateCarrierQuality({home: 'multi'}, ANCHORS);
  const unicomOnly = estimateCarrierQuality({home: 'unicom'}, ANCHORS);
  // 走电信的用户：多线必须比单线联通好
  assert.ok(multi.telecom < unicomOnly.telecom, '多线的电信应优于单线联通');
  // 走移动的用户：同上
  assert.ok(multi.mobile < unicomOnly.mobile, '多线的移动应优于单线联通');
});

test('基准缺失时不编造数字，留 null', () => {
  const value = estimateCarrierQuality({home: 'multi'}, {telecom: null, unicom: 22, mobile: null});
  assert.equal(value.telecom, null);
  assert.equal(value.mobile, null);
  assert.equal(value.unicom, 32);
  assert.equal(value.confidence.telecom, 'unknown');
});

test('归属未知时只给基准值，不加跨网加成', () => {
  const value = estimateCarrierQuality({home: 'unknown'}, ANCHORS);
  assert.equal(value.telecom, ANCHORS.telecom);
  assert.equal(value.confidence.telecom, 'unknown');
});

test('CARRIER_ANCHORS 三个运营商都有基准点', () => {
  for (const carrier of ['telecom', 'unicom', 'mobile']) {
    assert.ok(Array.isArray(CARRIER_ANCHORS[carrier]), `${carrier} 应有基准点数组`);
    assert.ok(CARRIER_ANCHORS[carrier].length > 0, `${carrier} 基准点不能为空`);
    for (const anchor of CARRIER_ANCHORS[carrier]) {
      assert.match(anchor.ip, /^\d+\.\d+\.\d+\.\d+$/, '基准点必须是 IPv4 字面量');
      assert.ok(typeof anchor.label === 'string' && anchor.label.length > 0);
    }
  }
});

// ---------- 既有逻辑（回归） ----------

test('median 忽略失败样本并抗单次超时', () => {
  assert.equal(median([100, 120, 110]), 110);
  assert.equal(median([80, 90, 3000]), 90);
  assert.equal(median([null, null]), null);
});

test('rankNodes 把连不上控制端口的节点排到最后', () => {
  const ranked = rankNodes([
    {id: 1, ok: false, control: 10, operator: 'multi', load: 10},
    {id: 2, ok: true, control: 300, operator: 'unicom', load: 50},
  ]);
  assert.deepEqual(ranked.map((n) => n.id), [2, 1]);
});

test('rankNodes 让多线优先于单线（即使单线延迟更低）', () => {
  const ranked = rankNodes([
    {id: 1, ok: true, control: 40, operator: 'unicom', load: 20},
    {id: 2, ok: true, control: 200, operator: 'multi', load: 20},
  ]);
  assert.deepEqual(ranked.map((n) => n.id), [2, 1]);
});

test('validateSwitch 拒绝迁移别人的隧道', () => {
  const result = validateSwitch({
    tunnelId: 111, nodeId: 45,
    tunnels: [{id: 111, name: 'someone_else', node: 2}],
    nodes: [{id: 45, name: '济南三线PLUS4'}],
    ownedName: 'DSHPal_remote_v1',
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, /不是本工具的/);
});

test('validateSwitch 放行合法迁移', () => {
  const result = validateSwitch({
    tunnelId: 111, nodeId: 45,
    tunnels: [{id: 111, name: 'DSHPal_remote_v1', node: 2}],
    nodes: [{id: 45, name: '济南三线PLUS4'}],
    ownedName: 'DSHPal_remote_v1',
  });
  assert.equal(result.ok, true);
});

test('tcpHandshake 对无法连接的端口返回 null 而不是抛错', async () => {
  assert.equal(await tcpHandshake('192.0.2.1', 9, 300), null);
});

test('probeNode 在无 asn/anchors 时也能正常返回（降级路径）', async () => {
  const result = await probeNode({id: 9, name: '济南三线PLUS4', host: '192.0.2.1', load: 50}, {samples: 1});
  assert.equal(result.ok, false);
  assert.equal(result.operator, 'multi');
  // 三线优先由名字判定，即使 ASN 缺失
  assert.equal(result.home, 'multi');
  // 没有基准时三网值必须全 null，不能编
  assert.equal(result.estimated.telecom, null);
});

test('probeNodes 空列表不发请求也不抛错', async () => {
  assert.deepEqual(await probeNodes([], {samples: 1}), []);
});