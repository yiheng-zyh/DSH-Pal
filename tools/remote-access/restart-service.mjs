import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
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
export function pickLaunchTarget(processes){
  const roots=(processes||[]).filter(entry=>entry&&entry.exe&&!isChildProcess(entry));
  if(!roots.length)return null;
  return roots.find(entry=>/harness/i.test(String(entry.name||'')))??roots[0];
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
          emit(run,'stopped',gone?`已停止 ${victims.length} 个进程（含子进程）`:`进程未在 ${Math.round(STOP_WAIT_MS/1000)} 秒内退出，继续启动新实例`);
        }
        emit(run,'launching','正在启动 DSH 桌面端…');
        const exe=target?.exe||'';
        // 根进程通常只有 exe、没有参数（Electron 用上次的 profile 自恢复）。
        // 真有参数就照抄 —— 但已经在 pickLaunchTarget 里排除了 --type= 与 runner.js。
        const args=(target?.args?.length?target.args:splitCommandLine(target?.command||'').slice(1)).filter(Boolean);
        if(!exe)throw Error('找不到 DSH 可执行文件，无法启动；请先在电脑上打开一次 DSH');
        await io.launch(exe,args);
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
      }
      const seconds=((Date.now()-run.startedAt)/1000).toFixed(1);
      emit(run,'done',`重启完成，用时 ${seconds} 秒`);
    }catch(error){
      emit(run,'failed',String(error?.message||error));
    }finally{
      if(activeId===run.id)activeId=null;
    }
  }

  /** Cookie → DSH 鉴权探针：只有已登录用户能让它 200。 */
  async function authenticated(cookie){
    if(!cookie)return false;
    const port=getTargetPort();
    if(!port)return false;
    const body=JSON.stringify({type:'client-request',rpcId:'pal-control-auth',method:'session/list',payload:{args:{_request:{}}}});
    return new Promise(resolve=>{
      let settled=false;
      const finish=value=>{if(!settled){settled=true;resolve(value);}};
      const req=http.request({
        host:'127.0.0.1',port,path:'/api/session/list',method:'POST',timeout:5000,
        headers:{'content-type':'application/json','content-length':Buffer.byteLength(body),
          'accept-encoding':'identity','cookie':String(cookie)},
      },reply=>{
        const chunks=[];
        reply.on('data',chunk=>{if(chunks.length<32)chunks.push(chunk);});
        reply.on('end',()=>{
          if(reply.statusCode!==200)return finish(false);
          try{
            const envelope=JSON.parse(Buffer.concat(chunks).toString('utf8'));
            finish(envelope?.result?.ok!==false);
          }catch{finish(false);}
        });
        reply.on('error',()=>finish(false));
      });
      req.on('timeout',()=>{req.destroy();finish(false);});
      req.on('error',()=>finish(false));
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
        const now=Date.now();
        history=history.filter(at=>now-at<3_600_000);
        if(history.length>=HOURLY_LIMIT)return send(429,{ok:false,error:'hourly-limit',retryAfterMs:60_000});
        const last=history[history.length-1];
        if(last&&now-last<RATE_LIMIT_MS)return send(429,{ok:false,error:'rate-limited',retryAfterMs:RATE_LIMIT_MS-(now-last)});
        const allowed=await authenticated(req.headers.cookie);
        if(!allowed)return send(401,{ok:false,error:'auth-required',detail:'需要已登录 DSH 的会话（Cookie 未通过 DSH 鉴权）'});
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

  return {claims,handle,snapshot,progressFile};
}
