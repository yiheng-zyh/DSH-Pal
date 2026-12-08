/**
 * 樱花 API 的节点/隧道编排层。
 *
 * 与 `nodes.mjs` 的分工：那边只管「测」，这边只管「改」。
 * 拆开的理由是只有这一层会真的调用 provider 变更接口，
 * 所以「什么情况下允许改」的判断必须集中在这里，一目了然。
 *
 * ## 变更安全约定（与 provision.mjs / setup-sakura.mjs 保持一致）
 * - 迁移前必须重新拉一次线上状态，不信任任何缓存里的 node/tunnel 快照；
 * - 迁移是 POST 变更，**结果不明确时不重试**，要求人工核对；
 * - 只迁 `validateSwitch` 放行的那一条隧道（名字必须是本工具的）；
 * - 不购买任何付费资源、不创建新隧道、不删除隧道。
 *
 * @module remote-access/node-switch
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import {loadSakuraToken} from './secure-store.mjs';
import {sakuraRequest, freeMainlandNodes} from './sakura.mjs';
import {validateSwitch} from './nodes.mjs';

/**
 * 本工具自有隧道的名字前缀。
 * 面板只允许操作这个前缀下的隧道 —— 用户在面板手建的其他隧道
 * （比如给别的服务用的）不该被这里的「切换节点」顺手改掉。
 */
export const OWNED_PREFIX = 'DSHPal_';

/**
 * 拉取免费国内节点，并把 `/node/stats` 的在线与负载合并进来。
 *
 * 为什么合并：`/nodes` 只返回节点静态信息，`load` 在 `/node/stats` 里。
 * 负载是排序的重要依据（同延迟下优先低负载），单独一份数据不够用。
 *
 * @param {string} token
 * @returns {Promise<{id:number,name:string,host:string,load:number|null}[]>}
 */
export async function listFreeNodes(token) {
  const [nodes, stats] = await Promise.all([
    sakuraRequest(token, '/nodes'),
    // 统计接口失败不应该让整个列表消失：降级为「负载未知」仍然可用。
    sakuraRequest(token, '/node/stats').catch(() => ({nodes: []})),
  ]);
  const loadById = new Map();
  for (const item of stats?.nodes ?? []) {
    if (item && Number.isInteger(item.id)) loadById.set(item.id, item.load ?? null);
  }
  return freeMainlandNodes(nodes).map((node) => ({
    id: node.id,
    name: node.name,
    host: node.host,
    load: loadById.get(node.id) ?? null,
  }));
}

/**
 * 在一次会话里反复用同一份 token，避免每 5 秒的探测都去解密凭据。
 * 凭据本身仍只在内存里，不落盘、不进日志。
 * @param {string} [directory]
 */
export async function openSakura(directory) {
  const token = await loadSakuraToken(directory);
  return {
    listNodes: () => listFreeNodes(token),
    listTunnels: () => sakuraRequest(token, '/tunnels'),
    migrate: (tunnelId, nodeId) =>
      sakuraRequest(token, '/tunnel/migrate', {
        method: 'POST',
        form: {id: String(tunnelId), node: String(nodeId)},
      }),
  };
}

/**
 * 执行一次节点迁移。
 *
 * @param {{client:object, tunnelId:number, nodeId:number, writeRestartSignal:()=>Promise<void>}} input
 * @returns {Promise<{ok:true, tunnel:object, node:object}|{ok:false, reason:string}>}
 */
export async function switchTunnelNode({client, tunnelId, nodeId, writeRestartSignal}) {
  // 重新拉线上状态：缓存里的 node 可能已经过期（用户刚在面板手动改过）。
  const [tunnels, nodes] = await Promise.all([client.listTunnels(), client.listNodes()]);
  const tunnel = tunnels.find((item) => item.id === tunnelId);
  const ownedName = tunnel?.name ?? '';
  const verdict = validateSwitch({tunnelId, nodeId, tunnels, nodes, ownedName});
  if (verdict.ok !== true) return {ok: false, reason: verdict.reason};
  if (!String(ownedName).startsWith(OWNED_PREFIX)) {
    return {ok: false, reason: `隧道 ${ownedName} 不属于 ${OWNED_PREFIX}*，拒绝迁移` };
  }

  try {
    await client.migrate(tunnelId, nodeId);
  } catch (error) {
    // 迁移失败：直接如实上报，不重试。
    // 重试可能把一条「其实已经迁了一半」的隧道再迁一次，状态更难收拾。
    return {ok: false, reason: `迁移请求失败：${String(error?.message ?? error).slice(0, 160)}` };
  }

  // 迁移是异步的：provider 侧需要几秒把隧道重新下发到新节点。
  // 不在这里 sleep 等待，而是让调用方自己去轮询 —— 面板每 2 秒拉一次状态，
  // 本来就有观察窗口，再叠一个阻塞等待只会让 HTTP 请求卡住。
  await writeRestartSignal();
  return {ok: true, tunnel: {...tunnel, node: nodeId}, node: nodes.find((item) => item.id === nodeId)};
}

/**
 * 写「请求重启 frpc」信号文件。
 *
 * ## 为什么用文件而不是直接 kill 进程
 * `run.mjs` 是 frpc 的父进程，只有它能安全地「kill 掉子进程并重新 spawn」。
 * 面板是 HTTP 处理器，直接跨模块去 kill 会绕过 run.mjs 里的重试计数、
 * 状态机与 graceful shutdown，留下一个「进程没了但状态还是 running」的残局。
 *
 * 所以这里只落一个信号，run.mjs 自己每轮检查并按它的既有逻辑重启。
 * 这样做还顺带满足两个性质：
 *   - 幂等：重复写同一个文件没有副作用；
 *   - 失败安全：写不进去只影响下次重启的早晚，不影响隧道继续跑。
 *
 * @param {string} directory
 */
export async function requestTunnelRestart(directory) {
  const file = path.join(directory, 'tunnel-restart.json');
  const temporary = `${file}.${process.pid}.tmp`;
  // 附带写入原因与时间，便于排查「为什么凌晨三点断过一次」。
  await fs.writeFile(temporary, JSON.stringify({at: Date.now(), reason: 'node-migrated'}));
  await fs.rename(temporary, file);
}

/**
 * 读取并**消费**重启信号（读后即删）。
 *
 * 读后即删是有意的：如果信号留着不清，run.mjs 每 5 秒都会重启一次 frpc，
 * 隧道会永远起不来。删除失败也返回 true（这次仍然重启），
 * 下次再删 —— 宁可多重启一次，也不能让隧道卡死在旧节点。
 *
 * @param {string} directory
 * @returns {Promise<{requested:boolean, reason:string}>}
 */
export async function consumeRestartRequest(directory) {
  const file = path.join(directory, 'tunnel-restart.json');
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch {
    return {requested: false, reason: ''};
  }
  let reason = '';
  try {
    reason = String(JSON.parse(text)?.reason ?? '');
  } catch {
    reason = 'unreadable';
  }
  await fs.rm(file, {force: true}).catch(() => {});
  return {requested: true, reason};
}
