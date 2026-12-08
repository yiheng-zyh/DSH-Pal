/**
 * 本机节点面板：探测 / 切换樱花节点的网页界面。
 *
 * ## 为什么必须独立成模块，而不是塞进 gateway.mjs
 * 这个面板会**修改 provider 状态**（迁节点）。网关主链路是纯转发的，
 * 让它沾上写操作，等于把「一个登录页」和「一个能改生产配置的控制台」
 * 放进同一个 Handler —— 一旦 Host 校验出漏洞，后果从「能看到页面」
 * 升级成「能改隧道」。拆开后，写操作的入口只在这一处，审起来清楚。
 *
 * ## 三道访问闸门（缺一不可）
 *
 * 1. **源地址必须是回环**
 *    `req.socket.remoteAddress` ∈ {127.0.0.1, ::1}。
 *
 * 2. **Host 头必须也是回环**
 *    ⚠️ 只查第 1 条是**不够的**：frpc 从本机连 `127.0.0.1:18772`，
 *    隧道转发进来的请求源地址同样是 127.0.0.1。所以必须再要求
 *    Host 是 `127.0.0.1:port` / `localhost:port`。隧道进来的请求
 *    Host 是 `www.r4cc18daz.nyat.app:12451`，在这一条被挡掉。
 *
 * 3. **一次性令牌换 Cookie**
 *    启动时生成随机令牌，只有带 `?t=<token>` 访问一次才能换到
 *    HttpOnly + SameSite=Strict 的会话 Cookie。这一步防两种攻击：
 *    - 同机其他用户/进程直接扫端口（不知道令牌就进不来）；
 *    - 恶意网页 CSRF（SameSite=Strict + 拒绝跨站 Origin +
 *      变更接口强制 application/json，三者叠加）。
 *
 * ## 与 DSH 认证的关系
 * 面板**不经过** DSH 的浏览器认证 —— 它是网关自己发的页面，不转发给 DSH。
 * 因此面板本身不做任何业务操作，只做节点运维。
 *
 * @module remote-access/local-panel
 */

import {randomBytes, timingSafeEqual} from 'node:crypto';

/** 面板路径前缀。 */
export const PANEL_PATH = '/local';

/** 会话 Cookie 名。 */
const COOKIE_NAME = 'dshpal_panel';

/** 面板会话有效期：2 小时。用完自动失效，不需要用户手动退出。 */
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;

/**
 * 判断这次请求是否来自本机回环（含 Host 校验）。
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
export function isLoopbackPanelRequest(req) {
  const remote = String(req.socket?.remoteAddress ?? '');
  const bare = remote.startsWith('::ffff:') ? remote.slice(7) : remote;
  if (bare !== '127.0.0.1' && bare !== '::1') return false;
  // Host 必须是回环：这是挡住「隧道转发进来」的关键一条。
  const host = String(req.headers.host ?? '').toLowerCase();
  if (host === '') return false;
  const withoutPort = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  return withoutPort === '127.0.0.1' || withoutPort === 'localhost' || withoutPort === '::1';
}

/**
 * 定时安全地比较两个字符串令牌。
 * 用 timingSafeEqual 而不是 === ：后者会在第一个不同字节就返回，
 * 理论上可被用来逐字节猜令牌。
 *
 * @param {string} a
 * @param {string} b
 */
function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * 从 Cookie 头里取某个 cookie。
 * @param {string|undefined} header
 * @param {string} name
 */
function readCookie(header, name) {
  if (typeof header !== 'string') return undefined;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return undefined;
}

/** HTML 转义：节点名来自 provider，不能直接信任它进 innerHTML。 */
function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 面板页面。刻意用最朴素的原生 JS：
 * 这个页面要能在任何一台只有 Edge/Chrome 的 Windows 上打开，
 * 不能依赖构建步骤，也不该引入 CDN（用户可能正好在断网时排查问题）。
 */
function pageHtml() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>DSH Pal 节点面板</title>
<style>
:root{color-scheme:light dark;--bg:#fff;--fg:#1a1a1a;--mut:#666;--line:#e3e3e3;--card:#fafafa;--ok:#0a7d32;--bad:#c62828;--warn:#b26a00;--accent:#1565c0}
@media (prefers-color-scheme:dark){:root{--bg:#16161a;--fg:#e8e8ea;--mut:#9a9aa2;--line:#2c2c33;--card:#1e1e24;--ok:#4ade80;--bad:#f87171;--warn:#fbbf24;--accent:#64b5f6}}
*{box-sizing:border-box}
body{margin:0;padding:24px;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--fg);line-height:1.5}
.wrap{max-width:1000px;margin:0 auto}
h1{font-size:20px;margin:0 0 4px}
.sub{color:var(--mut);font-size:13px;margin-bottom:20px}
.bar{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:16px}
button{font:inherit;padding:8px 16px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--fg);cursor:pointer}
button:hover:not(:disabled){border-color:var(--accent)}
button:disabled{opacity:.5;cursor:default}
button.primary{background:var(--accent);color:#fff;border-color:var(--accent)}
table{width:100%;border-collapse:collapse;font-size:14px}
th,td{text-align:left;padding:10px 12px;border-bottom:1px solid var(--line)}
th{font-size:12px;color:var(--mut);font-weight:600;text-transform:uppercase;letter-spacing:.03em}
tbody tr:hover{background:var(--card)}
tr.current{background:color-mix(in srgb,var(--accent) 10%,transparent)}
.pill{display:inline-block;padding:1px 8px;border-radius:99px;font-size:12px;background:var(--card);border:1px solid var(--line)}
.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}.mut{color:var(--mut)}
.msg{margin-top:16px;padding:12px 14px;border-radius:8px;border:1px solid var(--line);background:var(--card);font-size:14px;white-space:pre-wrap}
.note{margin-bottom:16px;padding:12px 14px;border-radius:8px;border:1px solid var(--line);background:var(--card);font-size:13px;color:var(--mut);line-height:1.6}
.svc{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:14px;font-size:14px}
.pill.multi{background:color-mix(in srgb,var(--ok) 18%,transparent);border-color:var(--ok)}
.hide{display:none}
</style></head><body><div class="wrap">
<h1>DSH Pal 节点面板</h1>
<div class="sub">樱花免费国内节点 · 每 5 分钟自动刷新 · <span id="stamp">尚未探测</span></div>
<div id="svc" class="svc"></div>
<div class="bar">
  <button id="btnRefresh">立即刷新测试</button>
  <button id="btnSwitch" class="primary" disabled>切换到选中节点</button>
  <span id="busy" class="mut hide">处理中…</span>
</div>
<div class="note">
  <strong>怎么读这张表：</strong>「控制端口」是本机连节点的实测延迟，它决定 frpc 能不能用上这个节点。<br>
  「运营商」是节点接入的线路 —— <strong>手机走广电/移动时，单线联通节点必然跨网，优先选三线或多线。</strong><br>
  手机侧的真实延迟只能由手机自己测，这里不伪造。
</div>
<table><thead><tr>
  <th style="width:28px"></th><th>节点</th><th>运营商</th><th>控制端口</th><th>负载</th><th>状态</th>
</tr></thead><tbody id="rows"><tr><td colspan="6" class="mut">加载中…</td></tr></tbody></table>
<div id="msg" class="msg hide"></div>
</div>
<script>
let selected=null;
function esc(v){return String(v==null?'':v).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function ms(v){return v==null?'<span class="bad">不通</span>':'<span class="ok">'+v+' ms</span>';}
function show(text,cls){const el=document.getElementById('msg');el.className='msg '+(cls||'');el.textContent=text;el.classList.remove('hide');}
function hide(){document.getElementById('msg').classList.add('hide');}
async function api(path,opts){
  const r=await fetch(path,Object.assign({credentials:'same-origin',headers:{'Content-Type':'application/json'}},opts||{}));
  const text=await r.text();
  let data;try{data=JSON.parse(text);}catch{throw new Error(text.slice(0,300));}
  if(!r.ok)throw new Error(data.reason||data.error||('HTTP '+r.status));
  return data;
}
function render(state){
  // 服务入口状态：这是唯一能代表「手机现在打不打得开」的指标。
  const svc=document.getElementById('svc');
  if(state.service){
    const s=state.service;
    svc.innerHTML='<span>当前服务入口 '+esc(s.host||'')+':'+esc(s.port||'')+'</span>'+
      (s.ok?'<span class="pill ok" style="border-color:var(--ok)">端到端通 '+s.latency+'ms</span>'
           :'<span class="pill bad" style="border-color:var(--bad)">端到端不通</span>');
  }else{svc.innerHTML='';}
  const tbody=document.getElementById('rows');
  const nodes=state.nodes||[];
  if(!nodes.length){tbody.innerHTML='<tr><td colspan="6" class="mut">暂无探测结果，点「立即刷新测试」</td></tr>';return;}
  tbody.innerHTML=nodes.map(n=>{
    const cur=state.current&&n.id===state.current.nodeId;
    const status=n.ok?'<span class="ok">本机可连</span>':'<span class="bad">连不上</span>';
    const op=n.operator==='multi'
      ? '<span class="pill multi">'+esc(n.operatorLabel)+'</span>'
      : '<span class="pill">'+esc(n.operatorLabel||'未知')+'</span>';
    return '<tr class="'+(cur?'current':'')+'">'+
      '<td><input type="radio" name="pick" value="'+n.id+'" '+(selected===n.id?'checked':'')+' '+(n.ok?'':'disabled')+'></td>'+
      '<td>'+esc(n.name)+(cur?' <span class="pill">当前</span>':'')+'</td>'+
      '<td>'+op+'</td><td>'+ms(n.control)+'</td>'+
      '<td>'+(n.load==null?'<span class="mut">—</span>':esc(n.load)+'%')+'</td>'+
      '<td>'+status+'</td></tr>';
  }).join('');
  tbody.querySelectorAll('input[name=pick]').forEach(el=>el.addEventListener('change',()=>{
    selected=Number(el.value);
    document.getElementById('btnSwitch').disabled=false;
  }));
  document.getElementById('stamp').textContent=state.at?('最近探测 '+new Date(state.at).toLocaleTimeString()):'尚未探测';
}
async function load(){
  try{render(await api('/local/nodes'));}
  catch(e){show('读取失败：'+e.message,'bad');}
}
document.getElementById('btnRefresh').addEventListener('click',async()=>{
  const b=document.getElementById('btnRefresh');b.disabled=true;
  document.getElementById('busy').classList.remove('hide');
  try{render(await api('/local/nodes/probe',{method:'POST',body:'{}'}));show('探测完成。','');}
  catch(e){show('探测失败：'+e.message,'bad');}
  finally{b.disabled=false;document.getElementById('busy').classList.add('hide');}
});
document.getElementById('btnSwitch').addEventListener('click',async()=>{
  if(selected==null)return;
  const b=document.getElementById('btnSwitch');b.disabled=true;
  document.getElementById('busy').classList.remove('hide');
  try{
    const r=await api('/local/nodes/switch',{method:'POST',body:JSON.stringify({nodeId:selected})});
    show('已提交迁移：'+r.node+'。\\nfrpc 会在几秒内重启并连到新节点，期间手机端会断一下。\\n下面每 2 秒自动刷新状态。','');
    pollUntilSettled();
  }catch(e){show('迁移失败：'+e.message,'bad');b.disabled=false;}
  finally{document.getElementById('busy').classList.add('hide');}
});
function pollUntilSettled(){
  let n=0;
  const timer=setInterval(async()=>{
    n+=1;
    try{const s=await api('/local/nodes');render(s);
      if(s.current&&s.current.nodeId===selected){clearInterval(timer);show('已切到 '+selected+' 号节点。','ok');document.getElementById('btnSwitch').disabled=true;selected=null;return;}
    }catch{}
    if(n>30){clearInterval(timer);show('迁移已提交，但 60 秒内未观察到节点变化，请到樱花面板核对。','warn');}
  },2000);
}
load();setInterval(load,30000);
</script></body></html>`;
}

/**
 * 创建面板处理器。
 *
 * @param {{
 *   prober: {refresh:Function, snapshot:Function},
 *   saKura?: object,
 *   client: {listTunnels:Function},
 *   tunnelId: number,
 *   switchNode: (nodeId:number)=>Promise<object>,
 *   origin: string,
 * }} options
 */
export function createLocalPanel({prober, client, tunnelId, switchNode}) {
  // 启动令牌：只在进程内，不落盘。URL 里带一次就换成 Cookie。
  const launchToken = randomBytes(24).toString('hex');
  /** @type {Map<string,number>} sessionId → 过期时间 */
  const sessions = new Map();

  function issueSession() {
    const id = randomBytes(24).toString('hex');
    sessions.set(id, Date.now() + SESSION_TTL_MS);
    return id;
  }

  function sessionValid(req) {
    const id = readCookie(req.headers.cookie, COOKIE_NAME);
    if (typeof id !== 'string') return false;
    const expires = sessions.get(id);
    if (expires === undefined) return false;
    if (Date.now() > expires) {
      sessions.delete(id);
      return false;
    }
    return true;
  }

  function send(res, status, body, headers = {}) {
    res.writeHead(status, {
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      // 面板只应被自己内联的脚本执行东西：禁止外部脚本、禁止被 iframe 嵌入。
      'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'x-content-type-options': 'nosniff',
      ...headers,
    });
    res.end(body);
  }

  function sendJson(res, status, value) {
    send(res, status, JSON.stringify(value), {'content-type': 'application/json; charset=utf-8'});
  }

  /** 读 JSON 请求体，带上限：面板只收一个小对象，不该吃掉内存。 */
  async function readJson(req) {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 16384) throw new Error('请求体过大');
      chunks.push(chunk);
    }
    if (bytes === 0) return {};
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }

  /**
   * 变更类请求的额外校验。GET 不适用。
   *
   * 三条一起看：
   *  - 必须是 application/json（跨站 <form> 只能发三种简单类型，发不了这个）；
   *  - 有 Origin 时必须等于面板自己的 origin（跨站 fetch 一定带 Origin）；
   *  - 令牌已由 Cookie 校验。
   * 这挡住「用户在浏览器里打开了一个恶意网页，网页偷偷 POST 到 127.0.0.1」。
   */
  function mutationAllowed(req) {
    const type = String(req.headers['content-type'] ?? '').toLowerCase();
    if (!type.startsWith('application/json')) return '需要 application/json';
    const originHeader = req.headers.origin;
    if (originHeader !== undefined) {
      const host = String(req.headers.host ?? '');
      try {
        if (new URL(String(originHeader)).host !== host) return '跨站请求被拒绝';
      } catch {
        return 'Origin 无效';
      }
    }
    return null;
  }

  /**
   * 同步判断这条路径是否归面板管。
   *
   * 单独拆出来是因为网关的 request 处理器是**同步**的：
   * 它必须当场决定「这条请求交不交给面板」，不能等一个 Promise。
   * 早先想直接比较 `handle(...)===true`，但那对 Promise 永远不成立，
   * 结果是面板请求掉进 DSH 白名单校验并拿到 403。
   *
   * @param {string} pathnameValue
   * @returns {boolean}
   */
  function claims(pathnameValue) {
    return typeof pathnameValue === 'string' && pathnameValue.startsWith(PANEL_PATH);
  }

  /**
   * 处理 `/local/*`。返回 true 表示已处理，false 表示不归它管。
   * @returns {Promise<boolean>}
   */
  async function handle(req, res, pathnameValue) {
    if (!claims(pathnameValue)) return false;

    // 闸门 1+2：源地址与 Host 都必须是回环。
    // 不满足时**什么都不说**，直接 404 —— 不给探测者确认「这里有东西」的机会。
    if (!isLoopbackPanelRequest(req)) {
      res.writeHead(404, {'cache-control': 'no-store'});
      res.end('Not found');
      return true;
    }

    const url = new URL(req.url, 'http://127.0.0.1');
    const token = url.searchParams.get('t');

    // 首次访问：用启动令牌换会话 Cookie，然后 302 到干净 URL（去掉 token）。
    // 去掉是有意的：token 留在地址栏会进历史记录、也可能被 Referer 带出去。
    if (pathnameValue === PANEL_PATH || pathnameValue === `${PANEL_PATH}/`) {
      if (token !== null) {
        if (!safeEqual(token, launchToken)) {
          send(res, 403, '令牌无效', {'content-type': 'text/plain; charset=utf-8'});
          return true;
        }
        const sessionId = issueSession();
        send(res, 302, '', {
          location: `${PANEL_PATH}/`,
          'set-cookie': `${COOKIE_NAME}=${sessionId}; Path=${PANEL_PATH}; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(
            SESSION_TTL_MS / 1000,
          )}`,
        });
        return true;
      }
      if (!sessionValid(req)) {
        send(
          res,
          401,
          '需要先打开带令牌的面板地址（终端里会打印）。',
          {'content-type': 'text/plain; charset=utf-8'},
        );
        return true;
      }
      send(res, 200, pageHtml(), {'content-type': 'text/html; charset=utf-8'});
      return true;
    }

    // 以下全部是 API：一律要求会话有效。
    if (!sessionValid(req)) {
      sendJson(res, 401, {ok: false, reason: '会话已失效，请重新打开带令牌的面板地址'});
      return true;
    }

    if (pathnameValue === `${PANEL_PATH}/nodes`) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, {ok: false, reason: 'method not allowed'});
        return true;
      }
      const state = prober.snapshot();
      // 当前节点：每次都现拉，保证切完之后立刻能看到新节点。
      // 拉不到不算错误 —— 面板仍应显示探测结果，只是「当前」标不出来。
      let current = null;
      try {
        const tunnels = await client.listTunnels();
        const tunnel = tunnels.find((item) => item.id === tunnelId);
        if (tunnel) current = {tunnelId: tunnel.id, nodeId: tunnel.node, name: tunnel.name};
      } catch {}
      sendJson(res, 200, {...state, current});
      return true;
    }

    if (pathnameValue === `${PANEL_PATH}/nodes/probe`) {
      if (req.method !== 'POST') {
        sendJson(res, 405, {ok: false, reason: 'method not allowed'});
        return true;
      }
      const rejected = mutationAllowed(req);
      if (rejected !== null) {
        sendJson(res, 403, {ok: false, reason: rejected});
        return true;
      }
      const state = await prober.refresh();
      sendJson(res, 200, state);
      return true;
    }

    if (pathnameValue === `${PANEL_PATH}/nodes/switch`) {
      if (req.method !== 'POST') {
        sendJson(res, 405, {ok: false, reason: 'method not allowed'});
        return true;
      }
      const rejected = mutationAllowed(req);
      if (rejected !== null) {
        sendJson(res, 403, {ok: false, reason: rejected});
        return true;
      }
      let body;
      try {
        body = await readJson(req);
      } catch (error) {
        sendJson(res, 400, {ok: false, reason: String(error?.message ?? error)});
        return true;
      }
      const nodeId = Number(body?.nodeId);
      if (!Number.isSafeInteger(nodeId) || nodeId < 1) {
        sendJson(res, 400, {ok: false, reason: 'nodeId 无效'});
        return true;
      }
      try {
        const result = await switchNode(nodeId);
        if (result.ok !== true) {
          sendJson(res, 409, {ok: false, reason: result.reason});
          return true;
        }
        sendJson(res, 200, {ok: true, node: result.node?.name ?? String(nodeId)});
      } catch (error) {
        sendJson(res, 500, {ok: false, reason: String(error?.message ?? error).slice(0, 200)});
      }
      return true;
    }

    sendJson(res, 404, {ok: false, reason: 'not found'});
    return true;
  }

  /** 面板地址（含启动令牌）。终端里打印给用户，点一次就进。 */
  function launchUrl(port) {
    return `http://127.0.0.1:${port}${PANEL_PATH}/?t=${launchToken}`;
  }

  return {claims, handle, launchUrl};
}
