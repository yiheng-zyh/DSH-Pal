/**
 * 真实网络下的探测自检（手动跑，不进 `node --test`）。
 *
 * 为什么不进测试套件：它会真的去连樱花节点，属于外部依赖。
 * 单元测试必须离线可跑，这个脚本是「装完之后确认真的测得通」的验收工具。
 *
 * 用法：node verify-nodes-live.mjs [抽样个数]
 */
import {openSakura} from './node-switch.mjs';
import {probeNodes, probeService, rankNodes} from './nodes.mjs';

const sampleCount = Number(process.argv[2] ?? '3');
const origin = process.env.DSHPAL_ORIGIN ?? 'https://www.r4cc18daz.nyat.app:12451';

const client = await openSakura();
const all = await client.listNodes();
console.log(`免费国内节点数 = ${all.length}`);

const sample = all.slice(0, Math.max(1, Math.min(sampleCount, all.length)));
console.log(`抽样探测：${sample.map((n) => n.name).join('、')}`);
console.log('');

const started = Date.now();
// 服务入口单独测一次：它只对当前节点成立，不能拿来横向比较候选节点。
const service = await probeService(origin);
console.log(`服务入口 ${service.host}:${service.port} → ${service.ok ? `通 ${service.latency}ms` : '不通'}`);
console.log('');

const results = await probeNodes(sample, {samples: 2, concurrency: 2});
const ranked = rankNodes(results);

console.log('排名  节点                  运营商   控制端口   负载    状态');
console.log('─'.repeat(68));
ranked.forEach((r, i) => {
  const control = r.control === null ? '不通' : `${r.control}ms`;
  const load = r.load === null ? '—' : `${r.load}%`;
  console.log(
    `${String(i + 1).padStart(3)}   ${r.name.padEnd(20)} ${String(r.operatorLabel).padEnd(8)} ${control.padStart(7)}   ${load.padStart(5)}   ${r.ok ? '本机可连' : '连不上'}`,
  );
});

const usable = ranked.filter((r) => r.ok).length;
console.log('');
console.log(`本机可连 ${usable}/${ranked.length}，耗时 ${Date.now() - started}ms`);

// 至少一个可连，否则说明是本机网络问题，而不是所有节点都挂了。
if (usable === 0) {
  console.error('全部连不上：请先检查本机网络。');
  process.exitCode = 1;
}
// 服务入口不通是重要信号：隧道此刻对手机是不可用的。
if (!service.ok) {
  console.error('服务入口不通：隧道当前端到端不可用，手机连不上是预期的。');
  process.exitCode = 1;
}