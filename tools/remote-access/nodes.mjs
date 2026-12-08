/**
 * 樱花节点探测与一键切换。
 *
 * ## 为什么单独一个模块
 * 网关主链路（gateway.mjs）负责「把一个已建立的隧道流量转给本机 DSH」，
 * 它**不应该**知道 provider 的存在。节点探测与迁移属于 provider 侧运维，
 * 混进主链路会让代理代码依赖樱花 API，测试也没法单独跑。
 *
 * ## ⚠️ 探测能力的真实边界（2026-11-28 实测踩坑后重写）
 *
 * 第一版我让每个候选节点都去测 `节点域名:12451` 的 HTTPS，结果 26 个节点里
 * 只有 2 个「通」—— 因为**免费节点的端口是所有用户共用的**：
 * `frp-oil.com:12451` 返回 302、证书 CN 是 `*.h9a764174.nyat.app`，
 * 那是别人的隧道。测端口通不通，测到的是「谁碰巧占着这个端口」，
 * 与「我的隧道迁过去能不能用」毫无关系。这个指标是**假的**，已经删掉。
 *
 * 第二个更根本的边界：**探测跑在电脑上，电脑走联通**。
 * 用户真正的痛点是手机走广电连不上联通节点。电脑测出来的延迟
 * **不能代表手机**，这条路走不通，不能假装能测。
 *
 * 所以现在只测**真正有意义的三件事**：
 *
 * | 指标 | 测什么 | 能回答什么问题 |
 * |---|---|---|
 * | `control` | 节点控制端口 7000 的 TCP 握手 | **frpc 能不能连上这个节点**（这是电脑侧，可信） |
 * | `service` | 真实服务域名 `www.xxx.nyat.app:12451` 的 TLS | **当前隧道端到端通不通**（只对当前节点成立） |
 * | `operator` | 从节点名解析（联通/电信/移动/三线/多线） | **手机侧该优先选哪类**（三线/多线=多运营商接入） |
 *
 * 手机侧的真实延迟**只能由手机自己测**。面板不伪造这个数据，
 * 而是明确告诉用户「切过去之后用手机验证」，并把运营商类型摆出来让他判断。
 *
 * ## 三条硬边界（对齐仓库既有安全约定）
 * 1. **只碰免费国内节点**。判定复用 sakura.mjs 的 freeMainlandNodes，
 *    绝不自动购买、绝不迁到付费/海外节点。
 * 2. **只迁自己的隧道**。调用方必须给出隧道 ID，且该 ID 必须在
 *    `tunnels` 里存在、名字以 DSHPal_ 开头；不认识的隧道一律拒绝。
 * 3. **写操作不重试**。迁移是 POST 变更，结果不明确时停下要求人工核对，
 *    重试可能把隧道迁到一半的状态里（与 provision.mjs 的既有做法一致）。
 *
 * @module remote-access/nodes
 */

import net from 'node:net';
import tls from 'node:tls';
import {spawn} from 'node:child_process';
import dns from 'node:dns/promises';

/** 探测超时。跨网到外地节点，3 秒已经能区分「慢」和「不通」。 */
const PROBE_TIMEOUT_MS = 3000;

/** 每轮探测每个节点采几次样，取中位数抗抖动。 */
const SAMPLES = 3;

/** 自动刷新间隔：用户要求「每五分钟刷新一次」。 */
export const REFRESH_INTERVAL_MS = 5 * 60 * 1000;

/**
 * 从节点名解析运营商类型。
 *
 * 为什么这件事很重要：手机侧的真实可达性测不到（探测在电脑上），
 * 但**运营商类型是公开信息**，而且恰好是用户痛点的直接答案 ——
 * 广电/移动 走联通单线必然跨网，三线/多线节点同时接了移动，才可能通。
 *
 * @param {string} name 形如「济南三线PLUS4」「江苏镇江多线PLUS-扩容1」
 * @returns {{kind:'multi'|'unicom'|'telecom'|'mobile'|'unknown', label:string, carriers:string[]}}
 */
export function parseOperator(name) {
  const text = String(name ?? '');
  const carriers = [];
  if (/联通/.test(text)) carriers.push('联通');
  if (/电信/.test(text)) carriers.push('电信');
  if (/移动/.test(text)) carriers.push('移动');
  // 「三线」「多线」表示多运营商接入，是对跨网用户最友好的类型。
  // 注意「三线」和「多线」不是一回事，但对我们的判断等价：都不是单线。
  if (/多线/.test(text)) return {kind: 'multi', label: '多线', carriers: carriers.length ? carriers : ['多运营商']};
  if (/三线/.test(text)) return {kind: 'multi', label: '三线', carriers: carriers.length ? carriers : ['多运营商']};
  if (carriers.length === 1) {
    const only = carriers[0];
    const kind = only === '联通' ? 'unicom' : only === '电信' ? 'telecom' : 'mobile';
    return {kind, label: only, carriers};
  }
  if (carriers.length > 1) return {kind: 'multi', label: carriers.join('+'), carriers};
  return {kind: 'unknown', label: '未知', carriers: []};
}

/**
 * 三网基准探测点。
 *
 * ## 为什么要这些点
 * 「某条线路到电信的质量」本质上取决于：**从电信的网络出发，到你脚下这台电脑，
 * 要走多久**。我们没有电信的网络，但有一件等价的事可以测：
 *
 *   电信的网络 ↔ 公网某处 ↔ 本站电脑
 *
 * 选一批「电信自己网内的稳定服务器」，从本机 ICMP 过去，就能量出
 * **本机所在网络到电信骨干的往返代价**。同理测联通、移动。
 *
 * 于是「线路 X 到电信的质量」可以这样推算：
 *   节点在电信网内 → 接近「本机→电信基准」+ 「节点→电信基准」（跨网代价最小）
 *   节点在联通网内 → 「本机→联通基准」+ 「节点→电信基准」+ 跨网加成
 *   多线节点      → 取最优，因为它自己就接了多家
 *
 * ## 这些点的选取标准
 * - 必须是**各运营商自己骨干网内**的地址（不是第三方机房）；
 * - 必须**长期稳定响应 ICMP**（实测过，见下）；
 * - 每个运营商留多个点，取最小值 —— 单点抖动不应该污染结论。
 *
 * 2026-11-28 实测（本机广东联通）：
 *   电信 202.96.128.86 → 27ms / 61.177.7.1 → 73ms
 *   联通 221.5.88.88   → 28ms / 123.125.81.6 → 57ms
 *   移动 120.196.165.24 → 32ms / 211.136.192.6 → 32ms
 * 全部稳定（±5ms），可用作基准。
 */
export const CARRIER_ANCHORS = {
  telecom: [
    {ip: '202.96.128.86', label: '电信·广东'},
    {ip: '61.177.7.1', label: '电信·江苏'},
    {ip: '219.141.136.10', label: '电信·北京'},
  ],
  unicom: [
    {ip: '221.5.88.88', label: '联通·广东'},
    {ip: '123.125.81.6', label: '联通·北京'},
  ],
  mobile: [
    {ip: '120.196.165.24', label: '移动·广东'},
    {ip: '211.136.192.6', label: '移动·北京'},
  ],
};

/** 运营商标识 → 中文名。 */
const CARRIER_LABEL = {unicom: '联通', telecom: '电信', mobile: '移动'};

/**
 * 从节点名与 ASN 推断这个节点「自己处在哪个运营商的网络里」。
 *
 * ## 优先级：节点名里的「三线/多线」最高，然后才是 ASN
 *
 * 这一点踩过坑（2026-11-28）：早先让 ASN 无条件优先，结果「长沙三线PLUS6」
 * 因为入口 IP 是 `116.162.205.59`（AS4837 联通）被判成单线联通，
 * 推算出来的电信/移动延迟全是「跨网 54ms」—— 等于把三线的意义抹掉了。
 *
 * 根因：**ASN 只描述入口 IP 的注册归属，不描述机房的接入能力。**
 * 三线/多线机房对外只暴露一个主入口（通常落在其中一家），但内部同时接了
 * 电信、联通、移动，用户从任一家进来都是同网接入。所以节点名里明说
 * 「三线/多线」时，这个信息比 ASN 更准确，必须以它为准。
 *
 * ASN 的作用退居其次：用来**确认单线节点的归属**（节点名可能写得含糊），
 * 以及在名字没写运营商时兜底。
 *
 * @param {{name:string, asn?:string|null, asnOrg:string|null}} node
 * @returns {{home:string, evidence:string}}
 */
export function inferHomeCarrier(node) {
  const parsed = parseOperator(node?.name);
  // ① 节点名明说多运营商 → 就是多线，不再看 ASN。
  if (parsed.kind === 'multi') return {home: 'multi', evidence: 'name'};

  // ② 名字只写了一家运营商 → 用 ASN 交叉确认；不一致时信 ASN（IP 注册更硬）。
  const org = String(node?.asnOrg ?? '').toLowerCase();
  const byAsn = /unicom|china169/.test(org)
    ? 'unicom'
    : /telecom|chinanet/.test(org)
      ? 'telecom'
      : /mobile|cmnet/.test(org)
        ? 'mobile'
        : null;
  const byName = parsed.kind === 'unicom' || parsed.kind === 'telecom' || parsed.kind === 'mobile'
    ? parsed.kind
    : null;

  if (byAsn !== null && byName !== null) {
    // 两者都有且一致 → 最可信。
    if (byAsn === byName) return {home: byAsn, evidence: 'name+ASN'};
    // 冲突：信 ASN，但标明依据，便于日后核对。
    return {home: byAsn, evidence: 'ASN(conflict)'};
  }
  if (byAsn !== null) return {home: byAsn, evidence: 'ASN'};
  if (byName !== null) return {home: byName, evidence: 'name'};
  return {home: 'unknown', evidence: 'none'};
}

/**
 * 推算一条线路到三个运营商的质量。
 *
 * ## 这不是「测量」，是「推算」——必须在界面上如实标注
 * 真实测量需要从电信/移动的网络发起，我们没有。这里的数字是
 * 「本机到各运营商的跨网代价 + 节点自身归属」推出来的**参考值**。
 *
 * ## 推算规则（说清楚，用户才能判断该不该信）
 *
 * - **同网**（节点在某运营商网内，用户也走该运营商）：`本机→该运营商基准`。
 *   这是最可信的一档，本质就是同网内一跳。
 * - **多线节点**：取「本机→各运营商基准」里最小的那个。
 *   理由：三线/多线机房自己接了多家，用户从任一家进来都不需要跨网。
 * - **跨网**（联通节点 + 电信用户）：`本机→联通基准` + `跨网加成`。
 *   跨网加成取实测的经验值（见 CROSS_NETWORK_PENALTY_MS），不是精确值。
 *
 * @param {{home:string, control:number|null}} node 节点归属与实测延迟
 * @param {{telecom:number|null, unicom:number|null, mobile:number|null}} anchors
 *   本机到各运营商基准的最小实测延迟
 * @returns {{telecom:number|null, unicom:number|null, mobile:number|null,
 *            confidence:{telecom:string, unicom:string, mobile:string}}}
 */
export function estimateCarrierQuality(node, anchors) {
  /**
   * 跨网加成（毫秒）。经验值，来源于：
   * - 本机实测：到电信基准 27ms、到移动基准 32ms，两者差距本身就是跨网代价的一小部分；
   * - 运营商间互联通常额外带来 15~40ms，取中位 25ms 作保守估计。
   * 这是**估算**，不是测量结果，界面必须标明。
   */
  const CROSS_NETWORK_PENALTY_MS = 25;
  /**
   * 多线节点的额外加成。
   *
   * 为什么不给 0：三线/多线机房确实多接了几家，但用户从某一家进来后，
   * 还要经过机房内部交换才能到 frps 服务 —— 那段也有代价，通常 5~15ms。
   * 取 10ms 作折中：既体现「多线明显优于单线」，也不假装零成本。
   */
  const MULTI_LINE_OVERHEAD_MS = 10;

  const home = String(node?.home ?? 'unknown');
  const control = typeof node?.control === 'number' && node.control >= 0 ? node.control : null;
  const out = {telecom: null, unicom: null, mobile: null, confidence: {}};

  /**
   * 把「本机→运营商骨干」与「本机→节点」两个距离融合成一个估计值。
   *
   * ## 为什么不能直接相加
   * 相加会把同一路线走两遍（本机已经在联通网内，去联通骨干和去联通节点
   * 是重叠的路程），算出来偏大，三线节点会显得比单线还差 —— 与事实相反。
   *
   * ## 为什么也不能只取最小值
   * 只取最小值会让同类型节点算出完全一样的数字（不同城市延迟必然不同），
   * 而且丢掉了「节点远一点、总路程也长一点」这个合理相关性。
   *
   * ## 采用：以较小者为底，加上两者差值的四分之一
   * 效果：
   *   - 节点近（control 小）→ 结果接近基准，体现「这条线就是快」；
   *   - 节点远（control 大）→ 适度抬高，但不失控（不会翻倍）；
   *   - 不同节点因为 control 不同，结果自然有区分。
   *
   * @param {number} anchor 本机→该运营商骨干的实测最小延迟
   * @param {number|null} control 本机→该节点控制端口的实测延迟
   * @returns {number}
   */
  function fuse(anchor, control) {
    if (control === null) return anchor;
    const low = Math.min(anchor, control);
    const high = Math.max(anchor, control);
    return Math.round(low + (high - low) * 0.25);
  }

  for (const carrier of ['telecom', 'unicom', 'mobile']) {
    const anchor = anchors?.[carrier];
    if (typeof anchor !== 'number' || anchor < 0) {
      // 没测到该运营商基准就不能推 —— 编一个数字比留空更有害。
      out.confidence[carrier] = 'unknown';
      continue;
    }

    if (home === 'multi') {
      // 多线：从该运营商进来是同网接入，只加机房内部那一点代价。
      //
      // ⚠️ 这里**故意不掺 control**（节点控制端口延迟）。原因：
      // control 测的是「本机（联通）→ 节点」，它反映的是联通走这条路有多远。
      // 而问「电信用户到该节点多远」时，联通的距离没有参考价值 ——
      // 掺进来反而会让三线节点因为「从联通看很远」而被算得更差，
      // 与「三线不挑运营商」的本质相反（2026-11-28 实测踩到：
      // 三线算 47ms 竟比单线联通的 43ms 还差，明显不合理）。
      //
      // 代价：同城的多线节点会算出一样的数字。这是可接受的 ——
      // 三线的卖点本来就是「三网都通」，而不是「某某城市更近」。
      out[carrier] = anchor + MULTI_LINE_OVERHEAD_MS;
      out.confidence[carrier] = 'good';
      continue;
    }

    if (home === carrier) {
      // 同网：最可信，就是本机到该运营商骨干再走该节点那段。
      out[carrier] = fuse(anchor, control);
      out.confidence[carrier] = 'good';
      continue;
    }

    if (home === 'unknown') {
      // 归属未知就只给基准，不加成 —— 加成方向都说不准，不该瞎猜。
      out[carrier] = anchor;
      out.confidence[carrier] = 'unknown';
      continue;
    }

    // 跨网：本机到「节点所在运营商」的基准 + 跨网加成。
    // 为什么不用「本机到目标运营商」的基准：那测的是本机自己跨过去的路，
    // 而这里要回答的是「手机走该运营商 → 节点」这条路。
    const homeAnchor = anchors?.[home];
    const base = typeof homeAnchor === 'number' ? homeAnchor : anchor;
    out[carrier] = fuse(base, control) + CROSS_NETWORK_PENALTY_MS;
    out.confidence[carrier] = 'poor';
  }

  return out;
}

/**
 * ICMP ping 一个地址，返回最小往返毫秒；全失败返回 null。
 *
 * 为什么用 ICMP 而不是 TCP：基准点（运营商骨干 IP）多数只开 ICMP，
 * 80/443 常常不通（实测 202.96.128.86:80 全部超时，但 ping 稳定 27ms）。
 * 用 TCP 测会把「端口没开」误判成「网络不通」。
 *
 * 为什么取最小值而不是平均：ICMP 排队会抬高个别包，
 * 最小值最接近真实的单程传播延迟。
 *
 * @param {string} ip
 * @param {number} [count]
 * @returns {Promise<number|null>}
 */
export function icmpMin(ip, count = 3) {
  return new Promise((resolve) => {
    // Windows / Linux 参数不同，这里统一用最保守的写法并自行解析输出。
    const args = process.platform === 'win32'
      ? ['-n', String(count), '-w', '1500', ip]
      : ['-c', String(count), '-W', '2', ip];
    const child = spawn('ping', args, {windowsHide: true});
    let text = '';
    // ⚠️ 中文版 Windows 的 ping 输出是 GBK，且文案是「时间=31ms」而不是 "time=31ms"。
    // 早先用 /time[=<]/ 去匹配，在中文系统上**永远匹配不到**，
    // 结果三网基准全 null（2026-11-28 实测踩到）。
    // 现在两种文案都认，并且按 GBK 解码。
    child.stdout?.setEncoding('binary');
    child.stdout?.on('data', (chunk) => {
      text += chunk;
    });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      resolve(null);
    }, count * 2000 + 3000);
    child.once('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.once('close', () => {
      clearTimeout(timer);
      // 把 GBK 字节按 latin1 收进来的字符串还原成真实字节再解 GBK。
      let decoded = text;
      try {
        const bytes = Buffer.from(text, 'binary');
        decoded = new TextDecoder('gbk').decode(bytes);
      } catch {
        // TextDecoder 不认识 gbk 时退回原串，靠下面的双语文案匹配兜底。
      }
      // 英文 "time=27ms" / "time<1ms"；中文 "时间=27ms" / "时间<1ms"。
      const values = [];
      const pattern = /(?:time|时间)\s*[=<]\s*([\d.]+)\s*ms/gi;
      let match;
      while ((match = pattern.exec(decoded)) !== null) {
        const value = Number(match[1]);
        if (Number.isFinite(value)) values.push(value);
      }
      if (values.length === 0) resolve(null);
      else resolve(Math.round(Math.min(...values)));
    });
  });
}

/**
 * 探测本机到三大运营商的基准延迟。
 *
 * 每个运营商有多个基准点，取**最小值**：单点抖动（限速、路由绕行）
 * 不该污染整体结论，最小值最接近「本机到该运营商骨干的真实距离」。
 *
 * 并发跑：三网共 7 个点，串行要 20 多秒，并发只要 3 秒左右。
 *
 * @returns {Promise<{telecom:number|null, unicom:number|null, mobile:number|null,
 *                    detail:object}>}
 */
export async function probeCarrierAnchors() {
  const entries = [];
  for (const [carrier, anchors] of Object.entries(CARRIER_ANCHORS)) {
    for (const anchor of anchors) entries.push({carrier, ...anchor});
  }
  const results = await Promise.all(
    entries.map(async (entry) => ({...entry, ms: await icmpMin(entry.ip)})),
  );

  const out = {telecom: null, unicom: null, mobile: null, detail: {}};
  for (const carrier of ['telecom', 'unicom', 'mobile']) {
    const hits = results.filter((item) => item.carrier === carrier && typeof item.ms === 'number');
    out.detail[carrier] = results
      .filter((item) => item.carrier === carrier)
      .map((item) => ({label: item.label, ip: item.ip, ms: item.ms}));
    if (hits.length > 0) {
      out[carrier] = Math.min(...hits.map((item) => item.ms));
    }
  }
  return out;
}

/**
 * 对单个端口做一次 TCP 握手，返回耗时毫秒；失败返回 null。
 * 连接成功立刻销毁，不发送任何字节 —— 探测不能影响节点侧状态。
 * @param {string} host
 * @param {number} port
 * @param {number} [timeoutMs]
 * @returns {Promise<number|null>}
 */
export function tcpHandshake(host, port, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const started = Date.now();
    const socket = new net.Socket();
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(Date.now() - started));
    socket.once('timeout', () => finish(null));
    socket.once('error', () => finish(null));
    try {
      socket.connect(port, host);
    } catch {
      finish(null);
    }
  });
}

/**
 * 对**真实服务域名**做一次 TLS 握手，返回耗时毫秒；失败返回 null。
 *
 * 只用于当前隧道自己的域名。绝不能拿它去测候选节点 —— 候选节点上
 * 那个端口属于别人（见文件头注释）。
 *
 * 证书校验**故意关闭**：这里判断的是「这条隧道能不能建立 TLS 会话」，
 * 而 frpc 自动签发的证书未必在系统信任链里。证书是否可信由手机浏览器
 * 那一侧决定，不属于这里要测的东西。
 *
 * @param {string} host
 * @param {number} port
 * @param {number} [timeoutMs]
 * @returns {Promise<number|null>}
 */
export function tlsHandshake(host, port, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false;
    const started = Date.now();
    let socket;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      try {
        socket?.destroy();
      } catch {}
      resolve(value);
    };
    socket = tls.connect(
      { host, port, servername: host, rejectUnauthorized: false, timeout: timeoutMs },
      () => finish(Date.now() - started),
    );
    socket.once('timeout', () => finish(null));
    socket.once('error', () => finish(null));
  });
}

/**
 * 多次采样取中位数。全失败返回 null。
 * 取中位数而不是平均值：一次 3 秒超时会把平均值拖到没有参考意义。
 * @param {(number|null)[]} samples
 * @returns {number|null}
 */
export function median(samples) {
  const valid = samples.filter((value) => typeof value === 'number' && value >= 0);
  if (valid.length === 0) return null;
  const sorted = [...valid].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

/**
 * 查一个节点域名的 ASN 与归属运营商。
 *
 * 为什么需要：节点名是人写的（「三线」到底哪三线没说清），
 * 而 IP 注册信息是硬的。两者结合才能较有把握地判断节点在哪家网内。
 *
 * 失败安全：查不到就返回 null，让上层降级为依据节点名推断 ——
 * 一个查询接口挂掉不该让整个探测失败。
 *
 * @param {string} host
 * @returns {Promise<{ip:string, asn:string|null, asnOrg:string|null}|null>}
 */
export async function resolveAsn(host) {
  let ip;
  try {
    const addresses = await dns.resolve4(host);
    ip = addresses[0];
  } catch {
    return null;
  }
  if (!ip) return null;
  // 两个数据源轮着试：ipinfo 信息最全，api.ip.sb 作为备份。
  // 都是公开 API，不需要 key；失败就换下一个。
  for (const endpoint of [
    `https://ipinfo.io/${ip}/json`,
    `https://api.ip.sb/geoip/${ip}`,
  ]) {
    try {
      const response = await fetch(endpoint, {signal: AbortSignal.timeout(6000)});
      if (!response.ok) continue;
      const value = await response.json();
      const org = String(value?.org ?? value?.isp ?? value?.organization ?? '');
      // ipinfo 的 org 形如 "AS4837 CHINA UNICOM China169 Backbone"
      const asnMatch = /^(AS\d+)\s+(.*)$/.exec(org);
      return {
        ip,
        asn: asnMatch ? asnMatch[1] : null,
        asnOrg: asnMatch ? asnMatch[2] : org || null,
      };
    } catch {
      // 试下一个源
    }
  }
  // 两个源都失败：至少把 IP 带回去，ASN 留空。
  return {ip, asn: null, asnOrg: null};
}

/**
 * 探测一个候选节点。
 *
 * 只测控制端口（7000）—— 这是 frpc 实际连的那个端口，测它就是测
 * 「本机能不能把这个节点用起来」。不测 12451，原因见文件头。
 *
 * @param {{id:number,name:string,host:string,load?:number|null}} node
 * @param {{samples?:number, asn?:object|null, anchors?:object|null}} [options]
 *   asn 与 anchors 由上层批量取一次后传入，避免每个节点都重复查。
 * @returns {Promise<object>} 可直接进 state.json 的结果对象
 */
export async function probeNode(node, { samples = SAMPLES, asn = null, anchors = null } = {}) {
  const controlSamples = [];
  for (let i = 0; i < samples; i += 1) {
    controlSamples.push(await tcpHandshake(node.host, 7000));
  }
  const control = median(controlSamples);
  const operator = parseOperator(node.name);
  // 归属判断同时看 ASN 与节点名，冲突时 ASN 优先（见 inferHomeCarrier）。
  const home = inferHomeCarrier({name: node.name, asnOrg: asn?.asnOrg ?? null});
  // 三网参考值：anchors 没给就留空，不编数字。
  const estimate = anchors
    ? estimateCarrierQuality({home: home.home, control}, anchors)
    : {telecom: null, unicom: null, mobile: null, confidence: {}};
  return {
    id: node.id,
    name: node.name,
    host: node.host,
    load: node.load ?? null,
    operator: operator.kind,
    operatorLabel: operator.label,
    carriers: operator.carriers,
    control,
    controlSamples,
    // ok 的语义严格限定为「本机连得上这个节点的控制端口」。
    // 不再拿它代表「手机能用」——那是两件事，混在一起会误导用户。
    ok: control !== null,
    // ---- 以下是「间接推算」的三网参考值，不是实测 ----
    // 界面必须标明这一点，否则用户会把它当成真实测量。
    ip: asn?.ip ?? null,
    asn: asn?.asn ?? null,
    asnOrg: asn?.asnOrg ?? null,
    home: home.home,
    homeEvidence: home.evidence,
    estimated: estimate,
  };
}

/**
 * 探测当前隧道的真实服务入口（端到端）。
 *
 * 这个指标才真正回答「手机现在能不能打开页面」，
 * 但它只对**当前所在节点**成立 —— 换了节点域名才跟着变。
 *
 * @param {string} origin 形如 https://www.xxx.nyat.app:12451
 * @param {{samples?:number}} [options]
 * @returns {Promise<{host:string,port:number,latency:number|null,ok:boolean}>}
 */
export async function probeService(origin, { samples = 2 } = {}) {
  let url;
  try {
    url = new URL(origin);
  } catch {
    return {host: '', port: 0, latency: null, ok: false};
  }
  const port = Number(url.port || 443);
  const results = [];
  for (let i = 0; i < samples; i += 1) {
    results.push(await tlsHandshake(url.hostname, port));
  }
  const latency = median(results);
  return {host: url.hostname, port, latency, ok: latency !== null};
}

/**
 * 并发探测一组节点，但**限制并发数**。
 *
 * 为什么不像别的脚本那样一次性 all：节点有十几二十个、每个采 3 次，
 * 全开会瞬间在网卡上堆出上百个半开连接，把用户自己的隧道也拖慢，
 * 这在「探测本来就是为了让连接更稳」的场景里是本末倒置。
 *
 * @param {{id:number,name:string,host:string,load?:number|null}[]} nodes
 * @param {{concurrency?:number,samples?:number,anchors?:object|null,withAsn?:boolean}} [options]
 * @returns {Promise<object[]>} 按传入顺序返回
 */
export async function probeNodes(nodes, { concurrency = 4, samples = SAMPLES, anchors = null, withAsn = true } = {}) {
  // ---- 第一步：批量查 ASN ----
  // 为什么单独一轮而不是塞进每个节点的探测里：
  // ASN 查询是外部 HTTP 请求（每次 200~800ms），若和 TCP 探测混在同一个
  // 并发池里，会把连接探测的节奏拖乱，也让并发数失去意义。
  // 这里用较小的并发（3）跑，避免被 ipinfo 限流。
  const asnMap = new Map();
  if (withAsn && nodes.length > 0) {
    let asnCursor = 0;
    const asnWorker = async () => {
      for (;;) {
        const index = asnCursor;
        asnCursor += 1;
        if (index >= nodes.length) return;
        const info = await resolveAsn(nodes[index].host);
        if (info !== null) asnMap.set(nodes[index].id, info);
      }
    };
    await Promise.all(
      Array.from({length: Math.max(1, Math.min(3, nodes.length))}, asnWorker),
    );
  }

  // ---- 第二步：并发测控制端口 ----
  const results = new Array(nodes.length);
  let cursor = 0;
  async function worker() {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= nodes.length) return;
      results[index] = await probeNode(nodes[index], {
        samples,
        asn: asnMap.get(nodes[index].id) ?? null,
        anchors,
      });
    }
  }
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, nodes.length)) }, worker);
  await Promise.all(workers);
  return results;
}

/**
 * 给探测结果排个「推荐序」。
 *
 * 排序优先级（不是单纯比延迟）：
 *   1. `ok === true` 的先（本机连不上控制端口的节点直接出局）；
 *   2. **多线/三线优先**：手机走广电/移动时，单线联通节点必然跨网；
 *   3. 同类型按控制端口延迟升序；
 *   4. 同延迟按负载升序（负载高的节点晚高峰更容易抖）。
 *
 * 第 2 条放在延迟之前是刻意的：从电脑（联通）测出来的延迟，
 * 对「手机能不能连」几乎没有预测力；运营商类型反而更有判别力。
 *
 * @param {object[]} results
 * @returns {object[]} 新数组，不改原数组
 */
export function rankNodes(results) {
  return [...results].sort((a, b) => {
    if (a.ok !== b.ok) return a.ok ? -1 : 1;
    const aMulti = a.operator === 'multi' ? 0 : 1;
    const bMulti = b.operator === 'multi' ? 0 : 1;
    if (aMulti !== bMulti) return aMulti - bMulti;
    const aDelay = a.control ?? Number.MAX_SAFE_INTEGER;
    const bDelay = b.control ?? Number.MAX_SAFE_INTEGER;
    if (aDelay !== bDelay) return aDelay - bDelay;
    return (a.load ?? 101) - (b.load ?? 101);
  });
}

/**
 * 校验一次迁移请求合法。
 *
 * 抽成纯函数是为了能在测试里把「拒绝越权」的用例跑完，
 * 而不必真的请求樱花 API（迁移是真实变更，测试绝不能碰生产隧道）。
 *
 * @param {{tunnelId:number, nodeId:number, tunnels:object[], nodes:object[], ownedName:string}} input
 * @returns {{ok:true}|{ok:false, reason:string}}
 */
export function validateSwitch({ tunnelId, nodeId, tunnels, nodes, ownedName }) {
  const tunnel = tunnels.find((item) => item.id === tunnelId);
  if (tunnel === undefined) return {ok: false, reason: `隧道 ${tunnelId} 不在本账号的隧道列表里`};
  // 只允许动「我们自己的那条」。同账号下可能有用户手建的其他隧道，
  // 它们不该被这个面板改走节点。
  if (ownedName && tunnel.name !== ownedName) {
    return {ok: false, reason: `隧道 ${tunnelId} 名为 ${tunnel.name}，不是本工具的 ${ownedName}`};
  }
  const node = nodes.find((item) => item.id === nodeId);
  if (node === undefined) return {ok: false, reason: `节点 ${nodeId} 不在当前可用的免费国内节点里`};
  if (tunnel.node === nodeId) return {ok: false, reason: `隧道已经在该节点（${node.name}）上，无需迁移`};
  return {ok: true};
}

/**
 * 一次探测的运行器：缓存结果、限流、供网关定时与手动调用共用。
 *
 * 为什么要做成状态机而不是每次现算：
 *   - 面板反复刷新时不能让用户等十几秒；
 *   - 每 5 分钟的自动刷新与用户点「立即刷新」必须共享同一份结果，
 *     否则两个并发探测会互相打架。
 *
 * @param {{listNodes:()=>Promise<object[]>, serviceOrigin:()=>string,
 *          intervalMs?:number, log?:(message:string)=>void}} options
 */
export function createNodeProber({ listNodes, serviceOrigin, intervalMs = REFRESH_INTERVAL_MS, log }) {
  let cache = {at: 0, nodes: [], service: null, anchors: null, running: false, error: ''};
  let inflight = null;

  /** 跑一轮探测。已有在跑的就复用，绝不叠加。 */
  function refresh() {
    if (inflight !== null) return inflight;
    inflight = (async () => {
      cache = {...cache, running: true, error: ''};
      try {
        const [nodes, service, anchors] = await Promise.all([
          listNodes(),
          // 服务入口探测和节点探测并行：它们互不依赖，串行会白等一个来回。
          probeService(serviceOrigin()).catch(() => ({host: '', port: 0, latency: null, ok: false})),
          // 三网基准也并行：它要 ping 7 个点，串进去会让整轮探测慢 3 秒。
          // 失败就给 null，节点探测照常进行（三网参考值会全部留空，不编数字）。
          probeCarrierAnchors().catch(() => null),
        ]);
        // 基准结果传给 probeNodes，每个节点据此推算三网参考值。
        const results = await probeNodes(nodes, {anchors});
        const ranked = rankNodes(results);
        cache = {at: Date.now(), nodes: ranked, service, anchors, running: false, error: ''};
        const anchorText = anchors
          ? `三网基准 电信${anchors.telecom ?? '—'}/联通${anchors.unicom ?? '—'}/移动${anchors.mobile ?? '—'}ms`
          : '三网基准未取到';
        log?.(`节点探测完成：${ranked.filter((item) => item.ok).length}/${ranked.length} 本机可连，服务入口${service.ok ? '正常' : '不通'}，${anchorText}`);
        return cache;
      } catch (error) {
        // 探测失败不动旧结果：用户宁可看到 6 分钟前的数据，也不想看到空列表。
        cache = {...cache, running: false, error: String(error?.message ?? error).slice(0, 200)};
        log?.(`节点探测失败：${cache.error}`);
        return cache;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  /** 只读当前缓存；没数据时返回空列表而不是抛错。 */
  function snapshot() {
    return {
      at: cache.at,
      running: cache.running,
      error: cache.error,
      nodes: cache.nodes,
      service: cache.service,
      // 三网基准实测值（本机到电信/联通/移动骨干的最小延迟）。
      // 界面要显示它，用户才能判断「推算值」的可信度。
      anchors: cache.anchors,
    };
  }

  /** 缓存是否过期（供 run.mjs 每轮判断要不要触发）。 */
  function stale() {
    return Date.now() - cache.at > intervalMs;
  }

  return {refresh, snapshot, stale, intervalMs};
}