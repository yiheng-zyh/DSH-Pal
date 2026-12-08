import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createDockerIo} from './docker-restart.mjs';

/**
 * 远程重启 DSH 桌面端（协调器）。
 *
 * 为什么这一段必须住在**网关进程**里，而不是 DSH 或 App：
 *   - 网关（run.mjs）与被重启的目标（DSH 桌面端）是两个独立进程，DSH 被
 *     杀掉时网关还活着 —— 这正是「不掉链子」的前提。重启过程中的进度事件
 *     也由网关自己吐，不依赖 DSH 的实时通道（那条通道随 DSH 一起死）。
 *   - 手机侧从请求到收进度全程只用网关的 `/pal-control/*`，不碰 `/api/*`，
 *     因此不受「DSH 挂了 → 上游 503」影响。
 *
 * 安全模型（没有账号体系，只能用已有的信任边界）：
 *   - `/pal-control/restart` 要求调用方**证明自己是已登录用户**。证明方式是
 *     把它带来的 Cookie 原样转发给 DSH 的 `session/list`（需要鉴权的 RPC），
 *     200 且 `result.ok !== false` 才算通过。也就是说：能通过 DSH 鉴权的人
 *     才能重启 —— 而这些人本来就能在电脑上跑命令，没有提权。
 *   - 进度事件 `/pal-control/events?run=<runId>` 用 runId 当能力凭据：它由
 *     协调器现生成（128 bit），只回给发起者，且重启期间 DSH 已经不在了，
 *     此时再要求 Cookie 鉴权是自相矛盾（会把自己的进度流挡在门外）。
 *   - 限流：90 秒一次、每小时 5 次。防止手滑或脚本把用户唯一的远程入口刷没。
 */

export const CONTROL_PREFIX='/pal-control';
const RATE_LIMIT_MS=90_000;
const HOURLY_LIMIT=5;
const STOP_WAIT_MS=20_000;
const READY_WAIT_MS=90_000;

/** 把 Windows 的 CommandLine 拆成 argv（保留引号内的空格）。 */
export function splitCommandLine(value){
  const text=String(value||'').trim();
  const out=[];
  let current='';
  let quoted=false;
  for(let i=0;i<text.length;i++){
    const ch=text[i];
    if(ch==='"'){quoted=!quoted;continue;}
    if(!quoted&&(ch===' '||ch==='\t')){
      if(current){out.push(current);current='';}
      continue;
    }
    current+=ch;
  }
  if(current)out.push(current);
  return out;
}

/**
 * 本仓库自带的重启助手（`tools/remote-access/restart-desktop.ps1`）。
 *
 * **不依赖任何第三方插件**：早先借用了 `dsh-restart-button` 的脚本，但那只在本机装了
 * 该插件时可用 —— 别人装个 Pal 就该能重启，不该要求他额外装插件。现在这份脚本跟着
 * 仓库一起发，路径只相对于本文件。
 */
export function findRestartHelper({exists=fsSync.existsSync, moduleUrl=import.meta.url}={}){
  const here=path.dirname(fileURLToPath(moduleUrl));
  const candidate=path.join(here,'restart-desktop.ps1');
  return exists(candidate)?candidate:null;
}

/**
 * 判断一个进程是否属于 DSH 桌面端。
 *
 * 真机取证（2026-12-06，本机实测）暴露出两个坑，所以判据收得很紧：
 *  1. **枚举器会自己命中自己。** 用来找进程的那条 PowerShell，命令行里就写着
 *     `*dsh-desktop-host*` 这串字面量 —— 早期版本直接 `command.includes('dsh-desktop-host')`
 *     把它也算成了 DSH。所以先排除 powershell/pwsh/cmd 和枚举脚本本身。
 *  2. **DSH 是一棵进程树。** 真机上同时存在 Electron 主进程、GPU 进程、utility 进程、
 *     渲染进程，以及 `dsh-subprocess-local/lib/runner.js` 拉起的每一次工具调用子进程
 *     （它们**也是** `DeepSeek Harness.exe`）。它们都该被关掉，但**不能**拿来当启动模板：
 *     渲染进程的参数（`--type=renderer`）喂给主进程会启动出畸形实例。
 * 所以这里只回答「是否属于这棵树」，**启动目标**由 [pickLaunchTarget] 单独挑。
 */
export function isDshProcess(entry){
  const name=String(entry?.name||'').toLowerCase();
  const command=String(entry?.command||'').toLowerCase();
  if(name==='powershell.exe'||name==='pwsh.exe'||name==='cmd.exe')return false;
  if(command.includes('win32_process'))return false;
  if(/deepseek[\s\S]*harness|harness[\s\S]*deepseek/.test(name))return true;
  return /dsh-desktop-host[\\/]lib[\\/]index\.js/.test(command);
}

/** 是不是 Electron 的子进程（渲染/GPU/工具调用），不能当启动模板。 */
export function isChildProcess(entry){
  const argv=splitCommandLine(entry?.command||'');
  return argv.some(arg=>arg.startsWith('--type=')||/subprocess-local[\\/]lib[\\/]runner\.js$/i.test(arg));
}

/**
 * 从进程清单里挑出「重启时该怎么启动」。
 *
 * 只认根进程：非 Electron 子进程、且 exe 存在的那些。优先挑名字像 Harness 的，
 * 再退回第一个根进程。一个根都挑不出来时返回 null（宁可报错，也不拿子进程的参数乱启动）。
 */
/**
 * 挑「重启时该用哪个 exe、带什么参数」。
 *
 * 只从根进程取**参数**（子进程的 `--type=renderer` 喂给主进程会启动出畸形实例）；
 * 但如果一个根都挑不出来（进程正在退出、或枚举刚好抓到半截），**仍然要能拿到 exe** ——
 * 2026-12-06 真机就是这样翻车的：杀掉了 5 个进程，却因为 `pickLaunchTarget` 返回 null
 * 而报「找不到可执行文件」，把用户的 DSH 停在关闭状态。
 * 兜底策略：任何一条记录里带 exe 就用它，参数留空（Electron 会用上次的 profile 自恢复）。
 */
export function pickLaunchTarget(processes){
  const list=(processes||[]).filter(entry=>entry&&entry.exe);
  if(!list.length)return null;
  const roots=list.filter(entry=>!isChildProcess(entry));
  const preferred=roots.find(entry=>/harness/i.test(String(entry.name||'')))??roots[0];
  if(preferred)return preferred;
  const fallback=list[0];
  return {...fallback, args:[], command:''};
}

/** 根进程判定（不是 Electron 子进程的那些）。 */
export function rootish(entry){
  return Boolean(entry?.exe)&&!isChildProcess(entry);
}

/**
 * 决策：这次重启走「插件助手（优雅）」还是「硬杀兜底」？
 *
 * 抽成纯函数是为了能在真机上**只读地**验证决策，不用真重启一次。
 */
export function resolveRestartPlan({processes,helperPath,owner}){
  if(!helperPath)return {mode:'process',reason:'no-helper',count:(processes||[]).length};
  // 1) 首选：按「谁在监听 DSH 端口」反查（Host = 端口占用者，壳子 = 它的父进程）。
  //    2026-12-06 真机教训：网关里的 `Get-CimInstance` 只回 8 条、且 CommandLine/exe
  //    都是空的，靠"枚举 + 命令行匹配"根本认不出 Host，于是每次都退回硬杀 → 崩溃弹窗。
  //    端口反查只依赖 TCP 表，不依赖命令行能不能读出来。
  // 注意：不要求 owner.exe 非空——提权 DSH 读不出 exe，但 PID 结构可信，
  // exe 交给助手脚本自己解析（它随后也会校验 mainPid 确实跑的就是那个 exe）。
  if(owner&&owner.hostPid&&owner.mainPid){
    return {
      mode:'helper',helperPath,count:(processes||[]).length,source:'port',
      host:{pid:owner.hostPid,exe:owner.exe,command:''},
      main:{pid:owner.mainPid,exe:owner.exe,command:''},
    };
  }
  // 2) 退回枚举匹配（枚举可信时它更精确：能区分 `--type=` 子进程）
  const list=processes||[];
  const host=list.find(entry=>/dsh-desktop-host[\\/]lib[\\/]index\.js/i.test(String(entry.command||'')));
  const main=list.find(entry=>rootish(entry));
  if(!host)return {mode:'process',reason:'no-host',count:list.length};
  if(!main)return {mode:'process',reason:'no-main',count:list.length};
  return {mode:'helper',helperPath,host,main,count:list.length,source:'enumerate'};
}

/**
 * 端口 → 监听者 → 它的父进程。用来在没有可信进程枚举时定位「Host + 壳子」。
 *
 * 只读，不改任何东西。任何一步拿不到就返回 null（调用方会退回普通重启）。
 */
export function resolveOwnerByPort(port,{runCommand=null}={}){
  const listenPort=Number(port)||0;
  if(!listenPort)return Promise.resolve(null);
  const execute=runCommand??((command,args)=>run(command,args,15000));
  const script=[
    `$c=Get-NetTCPConnection -LocalPort ${listenPort} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1`,
    'if(-not $c){ "{}"; exit 0 }',
    '$h=Get-CimInstance Win32_Process -Filter ("ProcessId=" + $c.OwningProcess) -ErrorAction SilentlyContinue',
    'if(-not $h){ "{}"; exit 0 }',
    '$m=Get-CimInstance Win32_Process -Filter ("ProcessId=" + $h.ParentProcessId) -ErrorAction SilentlyContinue',
    '@{hostPid=[int]$h.ProcessId;mainPid=[int]$h.ParentProcessId;exe=[string]$h.ExecutablePath;mainExe=[string]$m.ExecutablePath} | ConvertTo-Json -Compress',
  ].join('; ');
  return execute('powershell.exe',['-NoProfile','-NonInteractive','-Command',script]).then(result=>{
    if(!result?.ok)return null;
    let parsed=null;
    try{parsed=JSON.parse(String(result.stdout||'').trim());}catch{return null;}
    if(!parsed||!parsed.hostPid||!parsed.mainPid)return null;
    // exe 允许为空：提权（管理员）运行的 DSH 会让 CIM 读不出 ExecutablePath，
    // 但 hostPid/mainPid（PID 与父关系）仍然可读；exe 由助手脚本用
    // QueryFullProcessImageName 兜底解析（普通权限也能读提权进程的镜像路径）。
    return {hostPid:Number(parsed.hostPid),mainPid:Number(parsed.mainPid),exe:String(parsed.mainExe||parsed.exe||'')};
  }).catch(()=>null);
}

/**
 * 可靠版端口反查：单次失败会重试，端口过期时用指纹探测找真实端口再反查。
 *
 * 2026-12-06 23:37 事故：`plan` 只调一次 `resolveOwnerByPort`，那一次偶发返回
 * null（Get-NetTCPConnection / CIM 瞬时失败），plan 判成 `mode:"process"` 后退回
 * taskkill 硬杀 —— 正在跑的壳子看到 renderer 被杀，弹了「应用无法启动或已意外停止」。
 * 所以这里把"能不能拿到 owner"做扎实：
 *   1. 首选端口反查；失败重试一次（对付瞬时错误）；
 *   2. 仍失败时，用 DSH 指纹探测（HTTP 401/403 校验）找出真实端口再反查
 *      （对付 state.json 端口过期）；
 *   3. 全失败返回 null —— 由调用方**安全放弃**（绝不硬杀）。
 */
export async function resolveOwnerReliable({port,findDshPort=null,runCommand=null}={}){
  const attempt=target=>resolveOwnerByPort(target,{runCommand}).catch(()=>null);
  let owner=await attempt(port);
  if(owner)return owner;
  owner=await attempt(port);
  if(owner)return owner;
  if(typeof findDshPort==='function'){
    let realPort=null;
    try{realPort=await findDshPort({preferred:port});}catch{}
    if(realPort&&realPort!==Number(port))owner=await attempt(realPort);
  }
  return owner;
}

/**
 * 用**本仓库自带**的助手做「优雅重启」（`restart-desktop.ps1`，不依赖任何插件）。
 *
 * 为什么不再自己 taskkill（2026-12-06 真机后果）：强杀 Electron 的 Host/渲染进程时，
 * 还在运行的壳子认为自己崩了 —— 用户看到「应用无法启动或已意外停止 /
 * Desktop renderer exited: killed」的崩溃弹窗；重启后的实例还可能因为 user-data-dir
 * 与端口没释放而启动失败。
 *
 * 正确顺序（我们自己的脚本实现，逻辑与业界做法一致）：
 *   1. 校验 mainPid 跑的就是这个 exe、hostPid 是它的子进程（不满足就**什么都不做**）；
 *   2. `NtSuspendProcess` 冻结 Electron 主进程 —— 壳子看不到 Host 离开，因此没有崩溃弹窗；
 *   3. 关掉 Host（超时才强杀）；
 *   4. 结束冻结的壳子与残留子进程；
 *   5. **等 Web 端口释放**，再用原始参数把应用启起来（失败会重试）。
 * 这里只负责派它、读它的状态文件、把它的进度并进自己的阶段。
 *
 * @returns {Promise<boolean>} true = 已由助手接管（调用方不要再自己 kill/launch）
 */
export async function restartViaOwnHelper({helper,run,port,directory,plan,emit,log,sleep,dryRun=false,debug=()=>{}}){
  if(!plan?.main||!plan?.host){
    log('restart: 没有可靠的「壳子 + Host」结构，退回普通进程重启');
    return false;
  }
  const statusFile=path.join(os.tmpdir(),`pal-restart-${run.id.slice(0,8)}.status`);
  const spec={
    mainPid:plan.main.pid,
    hostPid:plan.host.pid,
    exe:plan.main.exe,
    port:Number(port)||0,
    relaunchArgs:'',
    statusFile,
    logFile:path.join(directory,'restart-desktop.log'),
    startDelayMs:700,
    hostExitTimeoutSec:10,
    dryRun:Boolean(dryRun),
  };
  try{fsSync.rmSync(statusFile,{force:true});}catch{}
  await emit(run,'stopping','正在冻结客户端外壳，让 DSH 优雅退出（不会弹崩溃提示）…');
  await new Promise((resolve,reject)=>{
    let child;
    try{
      child=spawn('powershell.exe',['-NoProfile','-ExecutionPolicy','Bypass','-File',helper],{
        env:{...process.env,PAL_RESTART_SPEC:JSON.stringify(spec)},
        // 不要 detached：网关本来就比 DSH 活得久，助手不需要脱离父进程；
        // 而 detached + stdio:ignore 在真机上让 PowerShell 一声不响地没执行（2026-12-06）。
        stdio:'ignore',windowsHide:true,
      });
    }catch(error){reject(error);return;}
    child.on('error',error=>{debug({event:'helper-spawn-error',message:String(error?.message||error)});reject(error);});
    child.on('exit',code=>debug({event:'helper-exit',code}));
    debug({event:'helper-spawn',pid:child.pid,helper,spec:{mainPid:spec.mainPid,hostPid:spec.hostPid,exe:spec.exe,port:spec.port}});
    resolve();
  });
  const startedAt=Date.now();
  const deadline=startedAt+90_000;
  const seen=new Set();
  let touched=false;
  let suspended=false;
  let portFree=false;
  while(Date.now()<deadline){
    await sleep(400);
    let value='';
    try{value=fsSync.readFileSync(statusFile,'utf8').trim();}catch{value='';}
    if(value)touched=true;
    // 助手 15 秒都没写状态 = 它根本没跑起来。此时**什么都还没改**（杀进程是助手干的），
    // 所以安全放弃，绝不退回硬杀：硬杀会给用户弹崩溃框，比「这次没重启成功」糟糕得多。
    if(!touched&&Date.now()-startedAt>15_000){
      throw Error('重启助手没有响应（未改动任何进程，DSH 仍在正常运行）');
    }
    if(value.startsWith('failed'))throw Error(`重启助手报告失败：${value}`);
    if(value==='dryrun-ok'){
      await emit(run,'stopping','演练：重启助手校验通过（进程结构正确，未改动任何进程）');
      return true;
    }
    if(value==='verified'&&!seen.has('verified')){
      seen.add('verified');
      await emit(run,'stopping','重启助手已校验进程结构，开始重启…');
    }
    if((value==='suspended'||value==='unsuspended')&&!seen.has('suspended')){
      seen.add('suspended');
      suspended=true;
      await emit(run,'stopping',value==='suspended'
        ?'客户端外壳已冻结，正在关闭 DSH（不会弹崩溃提示）…'
        :'外壳无法冻结（提权进程），已改为先关闭外壳再停 DSH（不会弹崩溃提示）…');
    }
    if(value==='port-free'&&!seen.has('port-free')){
      seen.add('port-free');
      portFree=true;
      await emit(run,'stopped','电脑端已停止，端口已释放');
    }
    if(value==='started'){
      await emit(run,'launching','正在启动 DSH 桌面端…');
      return true;
    }
    // 兜底：助手删掉状态文件时，说明它已经走到最后（或已经退出了）
    if(!value&&(portFree||suspended)){
      if(!portFree)await emit(run,'stopped','电脑端已停止');
      await emit(run,'launching','正在启动 DSH 桌面端…');
      return true;
    }
  }
  throw Error('重启助手 90 秒内没有完成重启');
}

/**
 * ready 之后补一次「把主窗口显示出来」。
 *
 * 真机取证（2026-12-06）：上一个实例被杀时窗口若处于隐藏/托盘状态，插件助手拉起
 * 的新实例会以**隐藏窗口**启动 —— 进程和端口都正常（手机端显示重启完成），但
 * 桌面上看不到 DSH，用户会以为电脑端没起来。这里在 ready 后等 10 秒（给 UI
 * 加载时间），窗口仍是隐藏状态就温和地显示出来（SW_SHOWNOACTIVATE，不抢焦点）。
 * 最小化的窗口 IsWindowVisible=true，不受影响。失败只记日志，不影响重启结果。
 */
async function ensureWindowVisible(port,log){
  await sleep(10_000);
  const owner=await resolveOwnerByPort(port);
  if(!owner?.mainPid)return;
  const script=`Add-Type @'
using System;using System.Text;using System.Runtime.InteropServices;
public class PalWindow{
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lp);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int c);
  delegate bool EnumWindowsProc(IntPtr h, IntPtr lp);
  public static int ShowIfHidden(uint target){
    int shown=0;
    EnumWindows((h,lp)=>{ uint pid; GetWindowThreadProcessId(h,out pid);
      if(pid==target){ var c=new StringBuilder(128); GetClassName(h,c,128);
        if(c.ToString()=="Chrome_WidgetWin_1"&&!IsWindowVisible(h)){ShowWindow(h,4);shown++;} }
      return true; }, IntPtr.Zero);
    return shown;
  }
}
'@; [PalWindow]::ShowIfHidden([uint32]${owner.mainPid})`;
  const result=await run('powershell.exe',['-NoProfile','-NonInteractive','-WindowStyle','Hidden','-Command',script],30000);
  const shown=Number(String(result?.stdout||'').trim())||0;
  if(shown>0)log(`restart: 新实例窗口处于隐藏状态，已温和显示（pid ${owner.mainPid}）`);
}

function powershellQuote(value){
  return `'${String(value).replace(/'/g,"''")}'`;
}

function run(command,args,timeoutMs=15000){
  return new Promise(resolve=>{
    let stdout='';
    let stderr='';
    let settled=false;
    let child;
    try{child=spawn(command,args,{windowsHide:true,stdio:['ignore','pipe','pipe']});}
    catch(error){resolve({ok:false,code:-1,stdout:'',stderr:String(error?.message||error)});return;}
    const timer=setTimeout(()=>{if(!settled){settled=true;try{child.kill();}catch{}resolve({ok:false,code:-2,stdout,stderr:'timeout'});}},timeoutMs);
    child.stdout?.on('data',chunk=>{stdout+=chunk.toString('utf8');});
    child.stderr?.on('data',chunk=>{stderr+=chunk.toString('utf8');});
    child.on('error',error=>{if(settled)return;settled=true;clearTimeout(timer);resolve({ok:false,code:-1,stdout,stderr:String(error?.message||error)});});
    child.on('close',code=>{if(settled)return;settled=true;clearTimeout(timer);resolve({ok:code===0,code,stdout,stderr});});
  });
}

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

export function windowsIo({log}){
   return {
    async list(){
      const script='$p=Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like "*dsh-desktop-host*" -or ($_.Name -like "*DeepSeek*" -and $_.Name -like "*Harness*") } | Select-Object ProcessId,Name,ExecutablePath,CommandLine; @($p) | ConvertTo-Json -Compress -Depth 4';
      const result=await run('powershell.exe',['-NoProfile','-NonInteractive','-Command',script],20000);
      if(!result.stdout.trim())return [];
      let parsed;
      try{parsed=JSON.parse(result.stdout);}catch{log?.(`restart: 进程枚举结果无法解析（${result.stderr.trim().slice(0,120)}）`);return [];}
      const rows=Array.isArray(parsed)?parsed:[parsed];
      return rows.filter(Boolean).map(row=>({
        pid:Number(row.ProcessId)||0,
        name:String(row.Name||''),
        exe:String(row.ExecutablePath||''),
        command:String(row.CommandLine||''),
      })).filter(entry=>entry.pid>0&&isDshProcess(entry));
    },
    async terminate(pid){
      // /T 带子树：DSH 会拉起渲染进程与 dsh 宿主，只杀父进程会留一堆孤儿。
      await run('taskkill.exe',['/PID',String(pid),'/T','/F'],15000);
    },
    async launch(exe,args){
      if(!exe)throw Error('没有可执行文件路径');
      const child=spawn(exe,args,{detached:true,stdio:'ignore',windowsHide:true});
      child.on('error',()=>{});
      child.unref();
    },
  };
}

export function posixIo({log}){
  return {
    async list(){
      const entries=await fs.readdir('/proc').catch(()=>[]);
      const found=[];
      for(const name of entries){
        if(!/^\d+$/.test(name))continue;
        const pid=Number(name);
        let raw='';
        try{raw=await fs.readFile(`/proc/${name}/cmdline`,'utf8');}catch{continue;}
        if(!raw)continue;
        const argv=raw.split('\0').filter(Boolean);
        if(!argv.length)continue;
        const command=argv.join(' ');
        if(!isDshProcess({name:path.basename(argv[0]||''),command}))continue;
        // /proc/<pid>/exe 才是真正的可执行文件；argv[0] 可能只是 'node'。
        let exe=argv[0];
        try{exe=await fs.readlink(`/proc/${name}/exe`);}catch{}
        found.push({pid,name:path.basename(exe||argv[0]||''),exe,command,args:argv.slice(1)});
      }
      return found;
    },
    async terminate(pid){
      try{process.kill(pid,'SIGTERM');}catch{}
      for(let i=0;i<40;i++){
        await sleep(250);
        try{process.kill(pid,0);}catch{return;}
      }
      try{process.kill(pid,'SIGKILL');}catch{}
    },
    async launch(exe,args){
      if(!exe)throw Error('没有可执行文件路径');
      const child=spawn(exe,args,{detached:true,stdio:'ignore'});
      child.on('error',error=>{log?.(`restart: 启动失败 ${error?.message||error}`);});
      child.unref();
    },
  };
}

/** dry-run 用的假 IO：只走状态机，不碰任何真实进程（自测与 App 联调用）。 */
function dryRunIo(){
  let alive=true;
  return {
    async list(){return alive?[{pid:4242,name:'DeepSeek Harness.exe',exe:'dry-run.exe',command:'dry-run.exe --profile desktop',args:['--profile','desktop']}]:[];},
    async terminate(){await sleep(200);alive=false;},
    async launch(){await sleep(200);alive=true;},
  };
}

/**
 * @param {object} options
 * @param {string} options.directory 数据目录（进度落盘在这里，网关重启后仍能看到历史）
 * @param {()=>number|null} options.getTargetPort 当前 DSH 端口（用于 Cookie 鉴权探针）
 * @param {(options?:object)=>Promise<number|null>} options.findDshPort 就绪探测（复用 discovery.mjs）
 * @param {(message:string)=>void} [options.log]
 * @param {boolean} [options.dryRun]
 * @param {'process'|'docker'} [options.mode] 默认按环境推断：设了 PAL_RESTART_CONTAINER 或
 *        PAL_RESTART_MODE=docker 就是容器模式
 * @param {string} [options.container] 容器模式下要重启的容器名（默认取 PAL_RESTART_CONTAINER）
 * @param {{socketPath?:string,host?:string,port?:number}} [options.docker] Docker 连接方式
 *        （默认 unix socket；测试用回环 TCP，因为 Windows 上不能把文件路径当 unix socket listen）
 */
export function createRestartService({directory,getTargetPort,findDshPort,log=()=>{},dryRun=false,platform=process.platform,mode,container,docker}){
  const containerName=container||process.env.PAL_RESTART_CONTAINER||'';
  const effectiveMode=mode||(containerName||process.env.PAL_RESTART_MODE==='docker'?'docker':'process');
  if(effectiveMode==='docker'&&!containerName)throw Error('容器模式必须给容器名（PAL_RESTART_CONTAINER）');
  const dockerConnection=docker||{socketPath:process.env.PAL_DOCKER_SOCKET||'/var/run/docker.sock'};
  const io=dryRun
    ?dryRunIo()
    :effectiveMode==='docker'
      ?createDockerIo({...dockerConnection,container:containerName,log})
      :platform==='win32'?windowsIo({log}):posixIo({log});
  const progressFile=path.join(directory,'restart-progress.json');
  const debugFile=path.join(directory,'control-debug.log');
  function debug(fields){
    try{fsSync.appendFileSync(debugFile,JSON.stringify({at:new Date().toISOString(),...fields})+'\\n');}catch{}
  }
  /** runId → {id, reason, phase, steps, listeners, startedAt, finishedAt, failure} */
  const runs=new Map();
  let activeId=null;
  let history=[]; // 最近若干次的启动时间戳，用于每小时限流

  function getRun(id){
    if(id&&runs.has(id))return runs.get(id);
    return null;
  }

  /**
   * 进度落盘：**串行 + 原子替换**。
   *
   * 早先写成「每个阶段各自 fire-and-forget 一次 writeFile」有两个坑，都不是理论问题：
   *   1) 两次写交叉时，读到的是半截 JSON（磁盘上文件的长度在增长，读侧看到 EOF 就当成结束）；
   *   2) 进程被看门狗杀掉时可能留下一个空文件，网关重启后「上次重启结果」直接丢失。
   * 所以：写链排队（后写的一定覆盖先写，不会交叉），并且先写 .tmp 再 rename
   * （同一分区内 rename 是原子的，读侧要么看到旧的完整内容，要么看到新的完整内容）。
   * 落盘本身失败不该影响重启流程，因此整条链 catch 掉。
   */
  let writeChain=Promise.resolve();
  function persist(run){
    const payload=JSON.stringify({id:run.id,reason:run.reason,phase:run.phase,steps:run.steps,startedAt:run.startedAt,finishedAt:run.finishedAt,failure:run.failure,dryRun},null,2);
    const temporary=`${progressFile}.tmp`;
    writeChain=writeChain.then(async()=>{
      await fs.writeFile(temporary,payload,{mode:0o600});
      await fs.rename(temporary,progressFile);
    }).catch(()=>{});
  }

  /**
   * 记一步进度。普通阶段立即广播；**终态（done/failed）等落盘完成后再广播**。
   *
   * 理由：客户端收到 done 就会去读 `restart-progress.json`（或直接关掉面板），
   * 如果那一刻文件里还停在 ready，用户重开的窗口会显示过期的「正在启动…」。
   * 中间阶段没必要等磁盘 —— 重启的实时感比这几毫秒的确定性更重要。
   */
  async function emit(run,phase,message){
    const step={seq:run.steps.length,phase,message:message||'',at:new Date().toISOString()};
    run.steps.push(step);
    run.phase=phase;
    if(phase==='done'||phase==='failed')run.finishedAt=Date.now();
    persist(run);
    const notify=()=>{
      log(`restart[${run.id.slice(0,8)}] ${phase}: ${message}`);
      for(const listener of [...run.listeners]){
        try{listener(step);}catch{}
      }
    };
    if(step.phase==='done'||step.phase==='failed'){
      const settled=writeChain.then(notify);
      await settled;
    }else{
      notify();
    }
    return step;
  }

  /**
   * 等进程真的消失。轮询间隔逐步放宽：Windows 上每次 list() 都要拉一次 PowerShell，
   * 固定 400ms 猛刷会在 20 秒里开 50 个进程，白白抢 CPU。
   */
  async function waitGone(pids,timeoutMs){
    const deadline=Date.now()+timeoutMs;
    let wait=400;
    while(Date.now()<deadline){
      const alive=new Set((await io.list().catch(()=>[])).map(entry=>entry.pid));
      if(!pids.some(pid=>alive.has(pid)))return true;
      await sleep(wait);
      wait=Math.min(Math.round(wait*1.6),2500);
    }
    return false;
  }

  async function waitPort(timeoutMs){
    const deadline=Date.now()+timeoutMs;
    while(Date.now()<deadline){
      const port=await findDshPort({preferred:getTargetPort()}).catch(()=>null);
      if(port)return port;
      await sleep(800);
    }
    return null;
  }

  async function execute(run){
    let target=null;
    try{
      if(effectiveMode==='docker'){
        // 容器模式：DSH 在**另一个容器**里，容器内看不见它的进程，只能通过 Docker API 停/启。
        emit(run,'stopping',`正在停止容器 ${containerName}…`);
        const running=await io.list();
        if(!running.length){
          emit(run,'stopped','容器当前没有运行（可能已经停了）');
        }else{
          await io.terminate();
          emit(run,'stopped',`容器 ${containerName} 已停止`);
        }
        emit(run,'launching',`正在启动容器 ${containerName}…`);
        await io.launch();
        if(dryRun){
          await sleep(800);
        }else{
          // 容器 Running 不等于 DSH 就绪（entrypoint 还要拉起 node），所以两步都要等。
          const up=await io.waitRunning?.(READY_WAIT_MS);
          if(up===false)throw Error(`容器 ${containerName} 在 ${Math.round(READY_WAIT_MS/1000)} 秒内没有回到 Running`);
        }
      }else{
        // 优先走**本仓库自带**的重启助手（不依赖任何插件）：它会冻结客户端外壳再重启，
        // 所以**不会**弹「应用无法启动或已意外停止」。结构对不上时才退回硬杀。
        const helperPath=(!dryRun&&platform==='win32')?findRestartHelper():null;
        const listed=await io.list();
        const owner=(!dryRun&&platform==='win32')
          ?await resolveOwnerReliable({port:getTargetPort()??0,findDshPort})
          :null;
        const plan=resolveRestartPlan({processes:listed,helperPath,owner});
        debug({event:'plan',mode:plan.mode,source:plan.source??null,reason:plan.reason??null,count:plan.count,owner:owner??null,
          hostPid:plan.host?.pid??null,mainPid:plan.main?.pid??null,mainExe:plan.main?.exe??null});
        let handled=false;
        if(plan.mode==='helper'){
          handled=await restartViaOwnHelper({
            helper:plan.helperPath,run,directory,plan,
            port:getTargetPort()??0,
            emit,log,sleep,debug,
          });
        }
        if(!handled){
          if(dryRun){
            emit(run,'stopping','（演练）跳过所有进程操作，不冻结、不停止、不启动');
            emit(run,'stopped','（演练）未改动任何进程');
            emit(run,'launching','（演练）不启动新实例');
          }else if(platform!=='win32'){
            // Linux 等非 Windows 平台：没有 Electron 壳子，不存在崩溃弹窗问题，停/启进程即可。
            emit(run,'stopping','正在关闭 DSH 桌面端…');
            const processes=await io.list();
            if(!processes.length){
              emit(run,'stopped','没有发现运行中的 DSH 进程（可能已经退出）');
            }else{
              // 启动模板必须在**杀之前**取好：真机上 DSH 是一棵树（主进程 + GPU/utility/渲染 +
              // 每次工具调用的 runner 子进程），拿错了就会用一个渲染进程的参数去启动主程序。
              target=pickLaunchTarget(processes);
              // 只杀根：`taskkill /T` 自带子树，逐个杀子进程既慢又会和父进程的清理抢时序。
              const roots=processes.filter(entry=>!isChildProcess(entry));
              const victims=roots.length?roots:processes;
              for(const entry of victims)await io.terminate(entry.pid);
              const gone=await waitGone(victims.map(entry=>entry.pid),STOP_WAIT_MS);
              if(!gone)throw Error(`旧进程在 ${Math.round(STOP_WAIT_MS/1000)} 秒内没有全部退出，本次重启中止（未启动新实例）`);
              emit(run,'stopped',`已停止 ${victims.length} 个进程（含子进程）`);
            }
            emit(run,'launching','正在启动 DSH 桌面端…');
            const exe=target?.exe||'';
            // 根进程通常只有 exe、没有参数（Electron 用上次的 profile 自恢复）。
            // 真有参数就照抄 —— 但已经在 pickLaunchTarget 里排除了 --type= 与 runner.js。
            const args=(target?.args?.length?target.args:splitCommandLine(target?.command||'').slice(1)).filter(Boolean);
            if(!exe)throw Error('找不到 DSH 可执行文件，无法启动；请先在电脑上打开一次 DSH');
            await io.launch(exe,args);
          }else{
            // Windows 真跑：**硬杀已从这条路径移除**（2026-12-06 23:37 事故）。
            // 硬杀 Electron 的 Host/渲染进程时，还活着的壳子会判定自己崩了，弹
            // 「应用无法启动或已意外停止 / Desktop renderer exited: killed」。
            // 宁可这次不重启（一个进程都不动），也绝不再弹框。
            const running=await io.list().catch(()=>listed);
            if(running.length){
              throw Error('认不出 DSH 的「壳子 + Host」结构，本次重启已放弃（未动任何进程，不会弹崩溃框）。请稍后重试');
            }
            throw Error('没有发现运行中的 DSH 进程，无法确定启动方式；请先在电脑上打开一次 DSH');
          }
        }
      }
      if(dryRun){
        await sleep(800);
        emit(run,'listening','（演练）端口已监听');
        emit(run,'ready','（演练）DSH 已应答');
      }else{
        const port=await waitPort(READY_WAIT_MS);
        if(!port)throw Error(`启动后 ${Math.round(READY_WAIT_MS/1000)} 秒内没有探到 DSH 端口`);
        emit(run,'listening',`端口 ${port} 已监听`);
        emit(run,'ready','DSH 已应答（端口指纹校验通过）');
        // 不阻塞 done：窗口显示是锦上添花，失败不影响重启结果。
        if(platform==='win32')void ensureWindowVisible(port,log).catch(()=>{});
      }
      const seconds=((Date.now()-run.startedAt)/1000).toFixed(1);
      await emit(run,'done',`重启完成，用时 ${seconds} 秒`);
      /**
       * 容器模式下重启完要**自己退出**，让 Docker 把网关重新挂到新网络命名空间。
       *
       * 原因：网关与 DSH 共享 netns（`network_mode: container:<DSH>`）。DSH 容器一重建，
       * 旧 netns 就没人用了 —— 网关进程还活着，但网络彻底失效（监听还在，却连不到新的 DSH）。
       * 退出后由 `restart: unless-stopped` 重新创建容器，Docker 会按容器名重新解析
       * `container:<DSH>`，从而挂到新实例的 netns 上。
       * 延迟 2 秒是为了让 `done` 这条 SSE 先送到手机。
       */
      if(effectiveMode==='docker'&&process.env.PAL_EXIT_AFTER_RESTART==='1'){
        log('restart: 重启完成，2 秒后退出进程以便 Docker 重新挂载网络命名空间');
        setTimeout(()=>process.exit(0),2000);
      }
    }catch(error){
      emit(run,'failed',String(error?.message||error));
    }finally{
      if(activeId===run.id)activeId=null;
    }
  }

  /**
   * 鉴权探针的诊断日志。
   *
   * 真机排查时最难回答的问题是「到底是我没带凭据、还是电脑端不认」。所以每次都记
   * 一行：探针拿到的 HTTP 状态 + Cookie 的**名字**（值绝不落盘）+ 失败时的错误码。
   * 没有这行，翻车时只能靠猜 —— 2026-12-06 就是靠它定位到「发来的是 dsh_pair，
   * 而我拿它去问了 DSH 自己的 /api」的。
   */
  const authLogFile=path.join(directory,'control-auth.log');
  function logAuth(fields){
    const line=JSON.stringify({at:new Date().toISOString(),targetPort:getTargetPort(),...fields});
    void fs.appendFile(authLogFile,line+'\n',{mode:0o600}).catch(()=>{});
  }
  /** 只取 Cookie 名，值一律不写。 */
  function cookieNames(cookie){
    return String(cookie||'').split(';').map(part=>part.split('=')[0].trim()).filter(Boolean).join(',')||'(none)';
  }

  /**
   * 鉴权探针：把手机带来的 Cookie 交给**插件自己的配对闸门**验一次。
   *
   * 2026-12-06 真机踩到的两个坑（都在这里修正）：
   *  1. 手机发来的是 `dsh_pair` —— 远程访问插件的**配对 Cookie**，不是 DSH 的登录
   *     Cookie。拿它去问 DSH 的 `/api/session/list` 只会得到 `403 forbidden`。
   *  2. 真正的闸门在 **`/remote/api/...`** 这一段（插件的设备鉴权）：没配对时回
   *     `403 {"error":{"code":"unpaired"}}`，配对有效才把请求转给 DSH。
   * 所以探针走 `/remote/api/session/list`，并且**不**转发 Host/Origin —— 带着公开
   * Host 反而会让它被当成跨源请求。
   */
  async function authenticated(cookie){
    if(!cookie){
      logAuth({result:'no-cookie'});
      return false;
    }
    const port=getTargetPort();
    if(!port){
      logAuth({result:'no-target',cookieNames:cookieNames(cookie)});
      return false;
    }
    const body=JSON.stringify({type:'client-request',rpcId:'pal-control-auth',method:'session/list',payload:{args:{_request:{}}}});
    const headers={
      'content-type':'application/json','content-length':Buffer.byteLength(body),
      'accept-encoding':'identity','cookie':String(cookie),
    };
    return new Promise(resolve=>{
      let settled=false;
      const finish=value=>{if(!settled){settled=true;resolve(value);}};
      const req=http.request({
        host:'127.0.0.1',port,path:'/remote/api/session/list',method:'POST',timeout:8000,headers,
      },reply=>{
        const chunks=[];
        reply.on('data',chunk=>{if(chunks.length<32)chunks.push(chunk);});
        reply.on('end',()=>{
          const text=Buffer.concat(chunks).toString('utf8');
          if(reply.statusCode!==200){
            // 403 且 code=unpaired = 这台手机没配对（或 Cookie 过期）；401 = 需要登录。
            const code=(()=>{try{return JSON.parse(text)?.result?.error?.code??'';}catch{return '';}})();
            logAuth({result:'http-'+reply.statusCode,errorCode:code||null,body:text.slice(0,120),cookieNames:cookieNames(cookie)});
            return finish(false);
          }
          try{
            const envelope=JSON.parse(text);
            const ok=envelope?.result?.ok!==false;
            logAuth({result:ok?'ok':'rpc-not-ok',cookieNames:cookieNames(cookie)});
            finish(ok);
          }catch{
            logAuth({result:'unparsable',body:text.slice(0,120),cookieNames:cookieNames(cookie)});
            finish(false);
          }
        });
        reply.on('error',error=>{
          logAuth({result:'reply-error',detail:String(error?.message||error)});
          finish(false);
        });
      });
      req.on('timeout',()=>{
        logAuth({result:'timeout',cookieNames:cookieNames(cookie)});
        req.destroy();finish(false);
      });
      req.on('error',error=>{
        logAuth({result:'request-error',detail:String(error?.message||error)});
        finish(false);
      });
      req.end(body);
    });
  }

  function claims(pathname){
    return pathname===CONTROL_PREFIX||pathname.startsWith(`${CONTROL_PREFIX}/`);
  }

  async function handle(req,res,pathname){
    const url=new URL(req.url,'http://127.0.0.1');
    const send=(status,payload)=>{
      const body=JSON.stringify(payload);
      res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','content-length':Buffer.byteLength(body)});
      res.end(body);
    };
    try{
      if(pathname===`${CONTROL_PREFIX}/restart`&&req.method==='POST'){
        if(activeId){const current=getRun(activeId);return send(409,{ok:false,error:'busy',runId:current?.id??null,phase:current?.phase??''});}
        // 没带 Cookie 和「带了但电脑端不认」是两件事：前者是 App 没取到凭据（多半是
        // 页面还没加载完/后台被冻住），后者是登录态过期。分开报，用户才知道该点哪里。
        if(!String(req.headers.cookie||'').trim()){
          return send(401,{ok:false,error:'no-cookie',detail:'请求没带登录凭据'});
        }
        const now=Date.now();
        history=history.filter(at=>now-at<3_600_000);
        if(history.length>=HOURLY_LIMIT)return send(429,{ok:false,error:'hourly-limit',retryAfterMs:60_000});
        const last=history[history.length-1];
        if(last&&now-last<RATE_LIMIT_MS)return send(429,{ok:false,error:'rate-limited',retryAfterMs:RATE_LIMIT_MS-(now-last)});
        const allowed=await authenticated(req.headers.cookie);
        if(!allowed)return send(401,{ok:false,error:'auth-required',detail:'手机与电脑端的配对凭据没通过校验（见 control-auth.log）'});
        const reason='远程重启';
        const run={id:randomBytes(16).toString('hex'),reason,phase:'accepted',steps:[],listeners:new Set(),startedAt:now,finishedAt:0,failure:''};
        runs.set(run.id,run);
        while(runs.size>8){const oldest=runs.keys().next().value;runs.delete(oldest);}
        activeId=run.id;
        history.push(now);
        emit(run,'accepted',`已收到重启请求（${dryRun?'演练模式':'真实执行'}）`);
        void execute(run);
        return send(202,{ok:true,runId:run.id,dryRun,durationHintMs:dryRun?3000:45000});
      }
      if(pathname===`${CONTROL_PREFIX}/events`&&req.method==='GET'){
        const run=getRun(url.searchParams.get('run'));
        if(!run)return send(404,{ok:false,error:'unknown-run'});
        res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8','cache-control':'no-store','connection':'keep-alive','x-accel-buffering':'no','retry':'2000'});
        const write=step=>{
          const payload=JSON.stringify({runId:run.id,phase:step.phase,message:step.message,seq:step.seq,at:step.at,dryRun});
          res.write(`id: ${step.seq}\ndata: ${payload}\n\n`);
        };
        run.steps.forEach(write);
        // 已经结束的 run 也照常回放，但不再挂监听器（否则永远不会关）。
        if(run.phase==='done'||run.phase==='failed'){res.end();return;}
        const listener=step=>{
          write(step);
          if(step.phase==='done'||step.phase==='failed')res.end();
        };
        run.listeners.add(listener);
        const ping=setInterval(()=>{if(!res.writableEnded)res.write(': ping\n\n');},15000);
        req.on('close',()=>{clearInterval(ping);run.listeners.delete(listener);});
        return undefined;
      }
      if(pathname===`${CONTROL_PREFIX}/status`&&req.method==='GET'){
        const run=getRun(url.searchParams.get('run'))||(activeId?getRun(activeId):null);
        if(!run){
          // 没有进行中的重启时，允许用 Cookie 鉴权看「上次结果」，方便排查。
          if(!await authenticated(req.headers.cookie))return send(401,{ok:false,error:'auth-required'});
          return send(200,{ok:true,phase:'idle',run:null,dryRun});
        }
        return send(200,{ok:true,phase:run.phase,run:{id:run.id,phase:run.phase,steps:run.steps,startedAt:run.startedAt,finishedAt:run.finishedAt},dryRun});
      }
      return send(404,{ok:false,error:'not-found'});
    }catch(error){
      if(!res.headersSent)send(500,{ok:false,error:String(error?.message||error)});
      else if(!res.writableEnded)res.end();
      return undefined;
    }
  }

  /** 网关把「可不可以重启／现在到哪一步」注入到 /api/pair/status，App 不用额外请求。 */
  function snapshot(){
    const run=activeId?getRun(activeId):null;
    return {available:true,phase:run?.phase??'idle',runId:run?.id??null,dryRun,mode:effectiveMode};
  }

  // authorize 单独导出：自更新控制面要用**同一套**配对凭据校验。
  // 复制一份校验逻辑会变成两处准入标准，一处改了另一处忘改 = 一半端点可被未配对设备访问。
  return {claims,handle,snapshot,progressFile,authorize:authenticated};
}
