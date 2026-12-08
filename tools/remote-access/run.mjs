import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {validateConfig,publishedOrigin} from './config.mjs';
import {dataDirectory,loadSakuraToken} from './windows.mjs';
import {findDshPort} from './discovery.mjs';
import {createGateway} from './gateway.mjs';
import {applyTrustedHost} from './trust.mjs';
import {advertisableAddresses,planDirectEntries} from './direct.mjs';
import tls from 'node:tls';
import {writeGatewayState} from './state.mjs';
import {createNodeProber, REFRESH_INTERVAL_MS} from './nodes.mjs';
import {createLocalPanel} from './local-panel.mjs';
import {createRestartService} from './restart-service.mjs';
import {createUpdateService} from './update-service.mjs';
import {TOOL_ROOT} from './update-check.mjs';
import {rollbackPendingUpdate} from './update-apply.mjs';
import {openSakura, switchTunnelNode, requestTunnelRestart, consumeRestartRequest, OWNED_PREFIX} from './node-switch.mjs';

/**
 * 启动期异常接管。
 *
 * 为什么需要：自更新换完文件就退出，新进程可能**起不来**（语法错、平台差异、
 * 依赖缺失）。若照默认行为直接崩溃，watchdog 每 5 分钟拉起一次、每次都崩，
 * 用户得到的是一个永远起不来的网关 —— 那比不更新糟得多。
 * 所以启动阶段出异常时：先把上一个版本的备份整体还原，再退出等重启。
 *
 * 为什么只在启动期接管：`uncaughtException`/`unhandledRejection` 一旦常驻，
 * 会让运行期真正的 bug 变成"静默失效"。第一轮 update() 跑完就摘掉这两个
 * 监听器，恢复 Node 的默认行为（崩溃 → watchdog 拉起），日志照常留证。
 */
let booting = true;
let startupHandled = false;
async function onStartupFailure(error) {
  if (startupHandled) return;
  startupHandled = true;
  const message = String(error?.message ?? error);
  console.error(`gateway startup failed: ${message}`);
  if (booting) {
    try {
      const result = await rollbackPendingUpdate({ directory: dataDirectory(), codeDir: TOOL_ROOT });
      if (result.ok) console.log(`update: 已回滚到 ${result.rolledBackTo ?? '上一个版本'}，退出等待重启`);
    } catch (rollbackError) {
      console.error(`update: 回滚失败 ${String(rollbackError?.message ?? rollbackError)}`);
    }
  }
  // 等日志落地再退出：watchdog 只认"端口不监听"，不读日志。
  setTimeout(() => process.exit(1), 200);
}
function releaseStartupHandlers() {
  process.off('uncaughtException', onStartupFailure);
  process.off('unhandledRejection', onStartupFailure);
}
process.on('uncaughtException', onStartupFailure);
process.on('unhandledRejection', onStartupFailure);

const directory=dataDirectory();
const config=validateConfig(JSON.parse(await fs.readFile(path.join(directory,'config.json'),'utf8')));
let targetPort=null,child=null,stopping=false,failures=0,restartAt=0,clientState='not-started';
// 隧道客户端被服务端拒绝时的脱敏原因（如「[400] frpc 版本号无效」）。
// 没有它，用户只能看到 running-unverified，无法判断隧道到底有没有在工作。
let clientReason='';
// 外部入口的**实测**可用性。frpc 报告 "隧道启动成功" 只证明它连上了节点，
// 不证明 publicOrigin 真能握手：auto_https 没生效时服务端只回 501 明文，
// 浏览器侧就是 ERR_SSL_PROTOCOL_ERROR（2026-11-04 两次复现）。
// 所以必须自己探一次 TLS，把真实结果报给 App。
let publicProbe={ok:null,detail:'',at:0};
let token;
let lastTrustCheck=0;
let lastTrustKey='';
let lastDirectKey='';
let lastStateWriteWarning=0;
// Reuse only a previously recorded port as a discovery hint, never as a
// trusted target. findDshPort fingerprints it again before forwarding.
let preferredPort=config.dshPort;
if(preferredPort===undefined){
  try{
    const previous=JSON.parse(await fs.readFile(path.join(directory,'state.json'),'utf8'));
    if(previous.publicOrigin===config.publicOrigin&&Number.isInteger(previous.targetPort)&&previous.targetPort>=1024&&previous.targetPort<=65535)
      preferredPort=previous.targetPort;
  }catch{}
}
if(config.provider==='sakura'){
  const digest=createHash('sha256').update(await fs.readFile(config.frpcPath)).digest('hex');
  if(digest!==config.frpcSha256)throw Error('frpc executable changed; verify it before starting');
  token=await loadSakuraToken(directory);
}
// 注意：getDirectEntries 的闭包里**不要**直接写 gateway.liveDirectEntries()。
// 该闭包在 createGateway 求值时就会被引用，而那时 gateway 还没赋值 ——
// 任何提前求值都会撞上 TDZ（ReferenceError），表现为"进程在跑但端口没监听"。
// 用 let 声明 + 延迟到实际调用时才读 gateway，是安全的。
let gatewayRef=null;
/**
 * 樱花节点面板（探测 + 切换）。只在 sakura provider 且网关已起来之后才装配；
 * 其它 provider 下保持 null，local-panel 的 handler 不会被挂上。
 * 声明在 createGateway 之前，因为 handleLocal 闭包要引用它。
 */
let localPanel=null;
let sakuraClient=null;
/**
 * 远程重启协调器。同样用 getter 延迟读取（TDZ 同 localPanel 那个坑）。
 * 它必须活在**本进程**里：DSH 被它杀掉时本进程还在，进度事件才发得出去。
 * PAL_RESTART_DRYRUN=1 时走演模式（不碰任何真实进程），专供 App 端联调 UI。
 */
let restartService=null;
/**
 * 自更新服务（检查/下载/替换/回滚）。用 let + 闭包延迟读，原因同上面 restartService：
 * createGateway 求值时它还不存在（TDZ）。
 *
 * autoApply 默认开：用户不在这台电脑前，装完就不再看电脑了 —— 必须自动送新版，
 * 否则新特性永远到不了他手上。关掉的方式是 config.json 的 update.autoApply=false。
 */
let updateService=null;
/** 上一轮的请求计数与最后一次"有业务"的时间，用来判断现在能不能重启。 */
let lastRequests=-1;
let lastRequestsAt=Date.now();
/**
 * 现在够不够"闲"。
 *
 * 替换文件本身不打断已建立的连接，**重启会**（隧道重连 + App 短线几秒）。
 * 所以在没有活跃请求、且已静默 45 秒时才重启 —— 用户最不可能正在操作手机。
 */
function idleForUpdate(){
  const stats=gatewayRef?gatewayRef.snapshot():{};
  const requests=Number(stats.requests??0);
  if(requests!==lastRequests){lastRequests=requests;lastRequestsAt=Date.now();}
  return Number(stats.active??0)===0&&Date.now()-lastRequestsAt>45000;
}
/**
 * 用独立重启器完成"替换后重启"。
 *
 * 不能在本进程里重启自己：新进程会撞上仍被占用的 18772（EADDRINUSE），而
 * watchdog 每 5 分钟才来一次。update-relaunch.mjs 会等本 PID 消失、确认端口
 * 空出来，再用零窗口的 .vbs 拉起 —— 用户手机上就是几秒钟的重连。
 */
function restartSelf(){
  try{
    const script=path.join(TOOL_ROOT,'update-relaunch.mjs');
    spawn(process.execPath,[script,String(process.pid),String(config.gatewayPort)],{
      detached:true,stdio:'ignore',windowsHide:true,
    }).unref();
    console.log('update: 已交给重启器，本进程即将退出');
  }catch(error){
    console.log(`update: 重启器未启动（${String(error?.message??error).slice(0,120)}），等待 watchdog 拉起`);
  }
  setTimeout(()=>{void stop().finally(()=>process.exit(0));},600);
}
/**
 * 控制面合并视图：gateway.mjs 只接受**一个** getControlService，
 * 而 /pal-control 下现在有两组端点（重启、更新）。这里按前缀分派，
 * 并把两者的状态合并进 /api/pair/status —— App 打开就能看到"能不能更新"。
 */
const controlHub={
  claims:pathname=>Boolean(restartService?.claims?.(pathname))||Boolean(updateService?.claims?.(pathname)),
  handle:(req,res,pathname)=>{
    // **更新在前**：restartService 的 claims 是 `/pal-control` 整个前缀，
    // 排在前面会把 `/pal-control/update/*` 也吃掉，表现是更新端点恒 404。
    const service=[updateService,restartService].find(entry=>entry?.claims?.(pathname));
    return service?service.handle(req,res,pathname):undefined;
  },
  snapshot:()=>({...(restartService?.snapshot?.()??{}),update:updateService?.snapshot?.()??null}),
};
const published=publishedOrigin(config);
const gateway=createGateway({publicOrigin:published,getTargetPort:()=>targetPort,
  getDirectEntries:()=>(gatewayRef?gatewayRef.liveDirectEntries():[]).filter(entry=>entry.listening),
  // 本机节点面板的 HTTP 入口。网关先同步问 claims()「这条请求归你管吗」，
  // 归它管就直接返回，不再转发给 DSH —— 面板不是 DSH 的页面。
  //
  // 注意传的是**getter**而不是 localPanel 本身：面板在 gateway.listen() 之后才装配，
  // 若在这里直接取值，createGateway 求值时 localPanel 还是 null，入口会永久失效。
  // 这与上面 getDirectEntries 用闭包延迟读 gatewayRef 是同一个坑，别踩第二次。
  getLocalPanel:()=>localPanel,
  // 远程重启 + 自更新控制面（/pal-control/*）。只在网关进程内活着，因此
  // DSH 重启期间手机的进度流不会断；鉴权与限流在 restart-service.mjs 里，
  // 更新端点复用同一份配对鉴权（见 controlHub）。
  getControlService:()=>controlHub,
  // 把隧道客户端的真实状态交给网关，用于 /api/pair/status 的诊断注入。
  // 用户在 App 里就能看到「隧道被拒绝 + 原因」，不必再靠命令行排查。
  getTunnelState:()=>({clientState,clientReason,provider:config.provider,
    // 实测的入口可用性：frpc 报"成功"但 TLS 不通时，这里会说 false + 原因。
    publicOk:publicProbe.ok,publicDetail:publicProbe.detail})});
// Bind first: duplicate launch fails before creating any provider client.
// 先接上引用再绑定端口：网关内部读直连清单时依赖 gatewayRef 已就绪。
gatewayRef=gateway;
restartService=createRestartService({
  directory,
  getTargetPort:()=>targetPort,
  findDshPort,
  dryRun:process.env.PAL_RESTART_DRYRUN==='1',
  log:message=>console.log(message),
});
await gateway.listen(config.gatewayPort);
console.log('Loopback gateway started; this does not establish business readiness.');
/**
 * 装配自更新。**必须在 listen 之后**：重启器要连的端口、要报告的地址都是这时才确定；
 * 也更不该在端口还没绑上时就去替换文件（那等于一边起一边改自己）。
 */
updateService=createUpdateService({
  directory,
  codeDir:TOOL_ROOT,
  // 环境变量是给"临时想跳过"用的；长期开关走 config.json 的 update 段。
  autoApply:config.update?.autoApply!==false&&process.env.PAL_UPDATE_AUTO!=='0',
  checkIntervalMs:config.update?.checkIntervalMinutes===0
    ?0
    :(config.update?.checkIntervalMinutes??30)*60*1000,
  isIdle:idleForUpdate,
  restarter:restartSelf,
  authorize:cookie=>restartService.authorize(cookie),
  log:message=>console.log(message),
});
updateService.start();
/**
 * 装配节点面板。
 *
 * 只对 sakura provider 生效：其它 provider（external / Cloudflare）没有「节点」
 * 这个概念，挂一个空面板只会让用户困惑。失败也不影响隧道 —— 面板是运维便利，
 * 不是隧道能不能用的前提，所以整段用 try 包住，出错只打日志。
 */
if(config.provider==='sakura'){
  try{
    sakuraClient=await openSakura(directory);
    const prober=createNodeProber({
      listNodes:()=>sakuraClient.listNodes(),
      // 服务入口探测用**真实的发布地址**：这是唯一能代表「手机现在打不打得开」的指标。
      // 注意不能拿 published 去测候选节点 —— 免费节点的端口是全用户共用的，
      // 测到的是别人的隧道（2026-11-28 实测：frp-oil.com:12451 证书 CN 是 *.h9a764174）。
      serviceOrigin:()=>published,
      intervalMs:REFRESH_INTERVAL_MS,
      log:message=>console.log(message),
    });
    localPanel=createLocalPanel({
      prober,
      client:sakuraClient,
      tunnelId:config.tunnelId,
      switchNode:nodeId=>switchTunnelNode({
        client:sakuraClient,tunnelId:config.tunnelId,nodeId,
        writeRestartSignal:()=>requestTunnelRestart(directory),
      }),
    });
    // 启动后先探一轮，用户不必先点「刷新」才有东西看。
    void prober.refresh();
    /**
     * 每 5 分钟自动刷新一次（用户明确要求）。
     *
     * 为什么用 unref()：这个定时器不能拖住进程退出。
     * 网关的生命周期由外层 while 循环管，定时器只是附属功能 ——
     * 加了 unref 之后，进程要停的时候不会被它卡住。
     *
     * 为什么不用 while 循环里判断 stale()：那个循环 5 秒转一次，
     * 靠它触发探测会让实际间隔变成「5 分钟 + 最多 5 秒」，而且逻辑散在两处。
     * 独立定时器语义更清楚，也不会因为某轮 update() 变慢而漂移。
     */
    const probeTimer=setInterval(()=>{void prober.refresh();},REFRESH_INTERVAL_MS);
    probeTimer.unref?.();
    console.log(`Node panel: ${localPanel.launchUrl(config.gatewayPort)}`);
  }catch(error){
    console.log(`Node panel disabled: ${String(error?.message??error).slice(0,160)}`);
  }
}
function startClient(){
  if(config.provider!=='sakura'||child||stopping)return;
  const env={...process.env,NATFRP_TOKEN:token,NATFRP_TARGET:String(config.tunnelId)};
  for(const key of Object.keys(env))if(/^(https?|all|no)_proxy$/i.test(key))delete env[key];
  child=spawn(config.frpcPath,['--proxy','none','--disable_log_color','--no_check_update','--watch',String(process.pid)],{
    env,cwd:directory,windowsHide:true,stdio:['ignore','pipe','pipe']
  });
  clientState='running-unverified';const began=Date.now();
  // 隧道是否曾成功启动过。用于区分「从未成功」和「成功过又报错」：
  // frpc 只在启动时输出一次 "start proxy success"，之后网络抖动可能刷出 error
  // 字样再自行重连，若让 error 无条件覆盖，状态会永久钉死在 client-reported-error，
  // 而进程其实一直在正常转发（2026-11-03 实测：frpc 活了 16 小时、网关监听正常，
  // state.json 却报 error）。真正的致命失败走 exit 分支的 waiting-to-retry。
  let tunnelStarted=false;
  // The upstream client may log its access token. Never persist raw client output.
  for(const stream of [child.stdout,child.stderr])stream.on('data',bytes=>{
    const text=bytes.toString('utf8');
    if(/start proxy success/i.test(text)){clientState='tunnel-started-unverified';tunnelStarted=true;}
    else if(/certificate.*(pending|issuing)|正在签发/i.test(text))clientState='certificate-pending';
    // frpc 被服务端拒绝时会直接打印形如 "[400] frpc 版本号无效" 的一行就退出，
    // 里面既没有 error 也没有 failed 字样 —— 早先的匹配规则完全漏掉这类致命拒绝，
    // 状态会一直停在 running-unverified，用户看不出隧道其实没工作。
    // 这里把「[4xx]/[5xx] + 任意原因」以及常见的拒绝措辞都识别为致命错误。
    // 注意必须排在通用 error 之前：拒绝信息里常同时带 error 字样，先匹配会被误判成普通抖动。
    else if(/^\s*\[\d{3}\]/m.test(text)||/版本号无效|invalid (client )?version|token .*(invalid|expired)|unauthori[sz]ed|forbidden/i.test(text)){
      clientState=tunnelStarted?'tunnel-degraded':'client-rejected';
      // 只留一行脱敏后的原因，供界面与诊断使用；绝不落地原始输出（可能含 token）。
      const line=text.split('\n').map(s=>s.trim()).filter(Boolean)[0]||'';
      clientReason=line.replace(/[A-Za-z0-9]{24,}/g,'***').slice(0,200);
    }
    // 最后才是通用 error/failed。但**正在重连中的抖动不要覆盖状态**：
    // frpc 的 --watch 会自行重连，日志里常有 "connection reset, retrying" 这类行，
    // 那时隧道实际在转发（2026-11-04 实测：requests 2.5s 涨了 52 次，状态却是
    // client-reported-error）。把"有实测流量"当更强的证据，日志只作参考。
    else if(/error|failed/i.test(text)){
      if(tunnelStarted||publicProbe.ok===true)clientState='tunnel-started-unverified';
      else clientState='client-reported-error';
    }
  });
  child.once('error',()=>{clientState='spawn-failed';});
  child.once('exit',code=>{
    child=null;if(stopping)return;
    failures=Date.now()-began>120000?0:failures+1;
    restartAt=Date.now()+Math.min(60000,2000*2**Math.min(failures,5));
    // 保留已判定出的致命原因（如服务端拒绝），不要用通用状态盖掉它 ——
    // 否则界面上只剩 waiting-to-retry，用户不知道是"网络抖"还是"被服务端拒绝"。
    if(clientState!=='client-rejected')clientState='waiting-to-retry';
    if(code!==0&&!clientReason)clientReason=`客户端退出，code=${code}`;
  });
}
/**
 * 探测 publicOrigin 是否真能完成 TLS 握手。
 *
 * 只做握手就断开：不发送业务请求，不消耗配对授予，也不触发认证流程。
 * 结果用于告诉用户"外部入口到底能不能用"，而不是让 frpc 的"启动成功"误导人。
 * @returns {ok:boolean|null, detail:string}  null 表示还没探过
 */
function probePublicOrigin(){
  let host, port;
  try{
    const url=new URL(published);
    host=url.hostname;
    port=Number(url.port||443);
  }catch{ return Promise.resolve({ok:false,detail:'入口地址无效'}); }
  return new Promise(resolve=>{
    let settled=false;
    // 先声明再连接：finish 里会引用 socket，早先把它写在 connect 之后，
    // 同步错误路径会撞上 TDZ（ReferenceError）。
    let socket;
    const finish=result=>{ if(settled)return; settled=true; try{socket?.destroy();}catch{} resolve(result); };
    socket=tls.connect({host,port,servername:host,rejectUnauthorized:false,timeout:10000},()=>{
      finish({ok:true,detail:''});
    });
    socket.on('error',e=>{
      // 典型：ERR_SSL_WRONG_VERSION_NUMBER = 对端说的是明文 HTTP，隧道 TLS 没起来
      finish({ok:false,detail:String(e.code||e.message||'TLS 失败').slice(0,120)});
    });
    socket.on('timeout',()=>finish({ok:false,detail:'TLS 握手超时'}));
  });
}

async function update(){
  /**
   * 处理「节点迁移后请求重启 frpc」。
   *
   * 为什么必须在 run.mjs 里做：只有父进程能安全地 kill 子进程并重新 spawn，
   * 同时把重试计数、clientState、publicProbe 一并归位。面板那边只写信号文件。
   *
   * 为什么不能只靠 frpc 的 --watch 自行重连：隧道在樱花侧的节点归属是服务端
   * 按隧道 ID 下发的，frpc 子进程只有在**重新登录**时才会拿到新节点地址。
   * 现有实现里 startClient() 只在 child===null 时启动，所以迁移后若不主动结束
   * 旧子进程，它会一直连着旧节点 —— 表现为「面板显示已迁走，页面却还是不通」。
   */
  if(config.provider==='sakura'){
    const restart=await consumeRestartRequest(directory);
    if(restart.requested){
      console.log(`Tunnel restart requested (${restart.reason||'unspecified'}); reconnecting to the migrated node.`);
      // 主动结束子进程：exit 回调会把 child 置空，下一轮 update() 自动重新 startClient()。
      // 这里**不**直接 startClient()，让既有的「exit → 退避 → 重启」状态机跑完整流程，
      // 避免出现两个 frpc 同时连同一条隧道（frpc 会报 proxy conflict）。
      if(child){
        try{child.kill();}catch{}
      }
      // 迁移刚发生，旧节点上的 TLS 探测结论立刻作废，否则面板会显示「入口正常」
      // 而实际上连接正在重建。
      publicProbe={ok:null,detail:'',at:0};
      clientState='waiting-to-retry';
      clientReason='节点已迁移，正在重连';
    }
  }
  // 主动探测外部入口的 TLS 可用性（每 30 秒一次，失败不影响其它逻辑）。
  // 为什么要自己探：frpc 只保证"连上节点"，auto_https 没生效时服务端仍只回
  // 明文 501，浏览器侧表现为 ERR_SSL_PROTOCOL_ERROR（2026-11-04 两次复现）。
  // 不探这一下，网关就只能看着 frpc 报"成功"，而用户实际连不上。
  if(Date.now()-publicProbe.at>30000){
    publicProbe.at=Date.now();
    probePublicOrigin().then(r=>{publicProbe.ok=r.ok;publicProbe.detail=r.detail;}).catch(()=>{});
  }
  // frpc 已经不在跑时，入口不可能可用：把上一次的探测结论作废，
  // 避免"进程被杀了，界面还说入口正常"（2026-11-04 实测踩到）。
  if(!child&&publicProbe.ok!==false){
    publicProbe.ok=false;
    publicProbe.detail=publicProbe.detail||'外部通道客户端未运行';
  }
  // direct 开关支持热重载：用户跑 configure-direct.mjs 后不必重启网关（自启任务由
  // 计划任务托管，重启会打断已有隧道会话）。只重载 direct 段 —— provider/frpc/
  // publicOrigin 变了必须重启，那是另一码事，不在这里悄悄生效。
  // 失败安全：读不到或校验不过就保留现值，一次写坏的 JSON 不能拖垮网关。
  try{
    const reloaded=validateConfig(JSON.parse(await fs.readFile(path.join(directory,'config.json'),'utf8')));
    const next=reloaded.direct??{enabled:false,ipv6:false,lan:false};
    const current=config.direct??{enabled:false,ipv6:false,lan:false};
    if(next.enabled!==current.enabled||next.ipv6!==current.ipv6||next.lan!==current.lan)config.direct=next;
  }catch{}
  // 直连入口（IPv6 / 局域网）每轮重新规划：地址变化是常态（隐私扩展、换网络、
  // DHCP 续期），只在期望集合变化时才触碰监听器与配置，避免 5 秒一次的无谓重绑。
  let directStates=[];
  if(config.direct?.enabled===true){
    const addresses=advertisableAddresses();
    const plan=planDirectEntries({
      enableIPv6:config.direct.ipv6===true,
      enableLAN:config.direct.lan===true,
      port:config.gatewayPort,
      ipv6:addresses.ipv6,
      ipv4:addresses.ipv4,
    });
    const key=plan.entries.map(entry=>`${entry.kind}|${entry.address}|${entry.port}`).join(',');
    if(key!==lastDirectKey){
      lastDirectKey=key;
      directStates=await gateway.syncDirect(plan.entries);
    }else directStates=gateway.directSnapshot();
  }else if(lastDirectKey!==''){
    lastDirectKey='';
    directStates=await gateway.syncDirect([]);
  }
  const directOrigins=directStates.filter(item=>item.listening).map(item=>item.origin);
  // 首次配对要过插件的 Host 校验，而插件的动态信任只认私有地址、不认全局 IPv6，
  // 所以每个直连 authority 都必须显式进 trustedHosts，且与 publicOrigin 同一次写入。
  // 节流：仅当直连 origin 集合变化或超过 60s 才写，避免每 5s 重写配置文件。
  const directKey=directOrigins.join(',');
  if(config.dshConfigPath&&(directKey!==lastTrustKey||Date.now()-lastTrustCheck>60000)){
    try{await applyTrustedHost(config.dshConfigPath,published,{extraOrigins:directOrigins});
      lastTrustKey=directKey;lastTrustCheck=Date.now();}catch{}
  }
  targetPort=await findDshPort({preferred:targetPort??preferredPort});
  if(targetPort!==null)preferredPort=targetPort;
  // Do not publish an external tunnel while initial DSH discovery is pending.
  if(targetPort!==null&&!child&&Date.now()>=restartAt)startClient();
  const value={updatedAt:new Date().toISOString(),pid:process.pid,targetAvailable:targetPort!==null,
    targetPort,clientState,clientReason,publicOrigin:published,customOrigin:config.customOrigin??null,businessVerified:false,...gateway.snapshot(),
    direct:directStates};
  const saved=await writeGatewayState(directory,value);
  if(!saved.ok&&Date.now()-lastStateWriteWarning>60000){
    lastStateWriteWarning=Date.now();
    console.warn(`Gateway status write failed (${saved.code}); the tunnel remains active and the next update will retry.`);
  }
  /**
   * 自更新的每轮钩子。tick 内部自己判断"有没有新版、够不够闲、是不是正在忙"，
   * 这里只负责给它机会 —— 不用 await，更新慢不该拖住隧道与 DSH 发现的刷新。
   */
  void updateService?.tick?.();
  /**
   * 第一轮跑完 = 新版本真的起来了（端口在听、DSH 发现跑过、状态写成功）。
   * 到这时才：
   *   1. 摘掉启动期异常接管（恢复 Node 默认行为，别把运行期 bug 吞成静默失效）；
   *   2. 删掉 update-pending.json —— 新版本从此"确认可用"，下次不会误回滚。
   */
  if(booting){
    booting=false;
    releaseStartupHandlers();
    void updateService?.noteStartup?.();
  }
}
async function stop(){
  if(stopping)return;stopping=true;
  // 先停定时器：更新检查在退出过程中发请求没有意义，还可能把退出拖慢。
  try{updateService?.stop?.();}catch{}
  if(child)child.kill();
  await gateway.close();
}
process.on('SIGINT',()=>{stop().finally(()=>process.exit(0));});
process.on('SIGTERM',()=>{stop().finally(()=>process.exit(0));});
try{
  while(!stopping){await update();await new Promise(resolve=>setTimeout(resolve,5000));}
}finally{await stop();}
