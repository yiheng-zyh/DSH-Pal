import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRestartService,splitCommandLine,isDshProcess,isChildProcess,pickLaunchTarget,findRestartHelper,resolveRestartPlan,resolveOwnerReliable} from './restart-service.mjs';

/**
 * 远程重启协调器的行为测试。
 *
 * 全部跑在 dry-run + 假 DSH 上：**绝不允许**在测试里真去 taskkill 用户正在用的
 * DSH —— 那会把当前对话自己杀掉，还验证不了任何东西。
 * 假 DSH 只实现一个 `POST /api/session/list`：带 good cookie 回 200（等价「已登录」），
 * 其它回 401。这样「鉴权必须是 DSH 说了算」这条不变量被真的测到，而不是打桩绕过。
 */

/**
 * 假插件闸门：行为照着 `@linxin666/dsh-remote-web-ui` 的真实现来 ——
 *   - 没有 `dsh_pair`（或值不对）→ 403 `{"result":{"ok":false,"error":{"code":"unpaired"}}}`
 *   - 配对有效 → 200 正常转发 session/list
 * 早期版本这里是「假 DSH 的 /api/session/list」，把路径和信任锚点都写错了，
 * 真机上因此出现「明明登录了却被判未登录」。所以这里必须锚在真形状上。
 */
function fakeDsh(){
  return new Promise(resolve=>{
    const server=http.createServer((req,res)=>{
      if(req.method==='POST'&&req.url==='/remote/api/session/list'){
        req.resume();
        req.on('end',()=>{
          const cookie=String(req.headers.cookie||'');
          if(!cookie.includes('dsh_pair=good')){
            const body=JSON.stringify({type:'server-response',result:{ok:false,error:{code:'unpaired',message:'this device is not paired with the desktop'}}});
            res.writeHead(403,{'content-type':'application/json','content-length':Buffer.byteLength(body)});
            res.end(body);
            return;
          }
          const body=JSON.stringify({result:{ok:true,value:{items:[]}}});
          res.writeHead(200,{'content-type':'application/json','content-length':Buffer.byteLength(body)});
          res.end(body);
        });
        return;
      }
      res.writeHead(404);res.end();
    });
    server.listen(0,'127.0.0.1',()=>resolve({server,port:server.address().port}));
  });
}

function startControl(service){
  return new Promise(resolve=>{
    const server=http.createServer((req,res)=>{
      const pathname=new URL(req.url,'http://127.0.0.1').pathname;
      assert.equal(service.claims(pathname),true);
      void service.handle(req,res,pathname);
    });
    server.listen(0,'127.0.0.1',()=>resolve({server,port:server.address().port}));
  });
}

function call(port,{method='GET',path:target='',headers={},body=null}={}){
  return new Promise((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',port,path:target,method,headers},res=>{
      const chunks=[];
      res.on('data',chunk=>chunks.push(chunk));
      res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString('utf8')}));
    });
    req.on('error',reject);
    req.setTimeout(8000,()=>{req.destroy();reject(Error('timeout'));});
    if(body)req.write(body);
    req.end();
  });
}

/** 读到 done/failed 或超时，返回收集到的 SSE 事件。 */
function waitEvents(port,runId,timeoutMs=12000){
  return new Promise((resolve,reject)=>{
    const events=[];
    const req=http.request({host:'127.0.0.1',port,path:`/pal-control/events?run=${runId}`},res=>{
      if(res.statusCode!==200){reject(Error(`events http ${res.statusCode}`));return;}
      let buffer='';
      res.on('data',chunk=>{
        buffer+=chunk.toString('utf8');
        let index;
        while((index=buffer.indexOf('\n\n'))>=0){
          const frame=buffer.slice(0,index);
          buffer=buffer.slice(index+2);
          const data=frame.split('\n').filter(line=>line.startsWith('data: ')).map(line=>line.slice(6)).join('');
          if(!data)continue;
          const parsed=JSON.parse(data);
          events.push(parsed);
          if(parsed.phase==='done'||parsed.phase==='failed'){res.destroy();resolve(events);return;}
        }
      });
      res.on('error',()=>{});
    });
    req.on('error',reject);
    setTimeout(()=>{req.destroy();resolve(events);},timeoutMs).unref();
    req.end();
  });
}

test('命令行拆分与进程识别只认 DSH 本体',()=>{
  assert.deepEqual(splitCommandLine('"C:\\a b\\DeepSeek Harness.exe" --profile desktop'),['C:\\a b\\DeepSeek Harness.exe','--profile','desktop']);
  assert.deepEqual(splitCommandLine(''),[]);
  assert.equal(isDshProcess({name:'DeepSeek Harness.exe',command:'"C:\\x\\DeepSeek Harness.exe" --profile desktop'}),true);
  assert.equal(isDshProcess({name:'node.exe',command:'node "C:\\y\\dsh-desktop-host\\lib\\index.js"'}),true);
  // 同名但不是 DSH：不能被杀
  assert.equal(isDshProcess({name:'DeepSeekChat.exe',command:'"C:\\x\\DeepSeekChat.exe"'}),false);
  assert.equal(isDshProcess({name:'chrome.exe',command:'chrome --app=D:/ds/foo'}),false);
});

/**
 * 这一组全部来自 2026-12-06 的真机取证。当时的两个缺陷都会导致「重启把用户环境搞坏」：
 * 把枚举器自己算进清单、以及拿渲染进程的参数当启动模板。
 */

test('重启助手随仓库一起发，不依赖任何第三方插件', () => {
  // 这是用户的硬要求：别人装了 Pal 却没有装任何重启插件，也必须能重启。
  const helper = findRestartHelper();
  assert.ok(helper, '仓库里必须有 restart-desktop.ps1');
  assert.ok(!/node_modules|dsh-restart-button/i.test(helper), `助手不能来自 node_modules 或第三方插件：${helper}`);
  const text = fsSync.readFileSync(helper, 'utf8');
  // PS 5.1 按 ANSI 读无 BOM 脚本：混入非 ASCII 会静默编译失败（本机踩过）
  assert.equal(/[^\x00-\x7F]/.test(text), false, 'restart-desktop.ps1 必须是纯 ASCII');
  assert.ok(text.includes('NtSuspendProcess'), '必须先冻结外壳，否则会弹崩溃框');
  assert.ok(text.includes('PAL_RESTART_SPEC'), '契约必须是环境变量 + 状态文件，不引外部依赖');
});

test('结构对不上时不硬来（plan 退回 process；Windows 调用方随后安全放弃）', () => {
  // 只有 helper、没有 host/main：plan 必须退回 process，而不是拿半截信息去杀。
  // Windows 上调用方拿到 process 后**不会**再硬杀（2026-12-06 23:37 弹框事故），
  // 而是直接放弃并报错——这条约定在 restart-service 的 execute 里。
  const plan = resolveRestartPlan({
    processes: [{pid: 1, name: 'DeepSeek Harness.exe', exe: 'C:\\h\\DeepSeek Harness.exe', command: '"C:\\h\\DeepSeek Harness.exe"'}],
    helperPath: 'C:\\x\\restart-desktop.ps1',
    owner: null,
  });
  assert.equal(plan.mode, 'process');
  assert.equal(plan.reason, 'no-host');
});

test('端口反查失败会重试，端口过期时用指纹端口再反查', async () => {
  const okJson = '{"hostPid":372,"mainPid":62564,"exe":"C:\\\\h\\\\DeepSeek Harness.exe","mainExe":"C:\\\\h\\\\DeepSeek Harness.exe"}';
  // 前两次空（模拟瞬时失败），第三次（指纹端口 5678）成功
  const outputs = ['{}', '{}', okJson];
  let calls = 0;
  const runCommand = async () => ({ ok: true, stdout: outputs[Math.min(calls++, outputs.length - 1)] });
  const owner = await resolveOwnerReliable({
    port: 1234,
    runCommand,
    findDshPort: async () => 5678,
  });
  assert.ok(owner, '重试后应拿到 owner');
  assert.equal(owner.hostPid, 372);
  assert.equal(owner.mainPid, 62564);
  assert.equal(calls, 3);
});

test('端口反查彻底失败时返回 null（由调用方安全放弃，绝不硬杀）', async () => {
  const owner = await resolveOwnerReliable({
    port: 1234,
    runCommand: async () => ({ ok: true, stdout: '{}' }),
    findDshPort: async () => null,
  });
  assert.equal(owner, null);
});

test('端口反查优先于进程枚举（网关里枚举读不出命令行）', () => {
  // 真机证据：网关进程内 Get-CimInstance 只回 8 条且没有 CommandLine → 枚举必然失败。
  const plan = resolveRestartPlan({
    processes: [],
    helperPath: 'C:\\x\\restart-desktop.ps1',
    owner: {hostPid: 372, mainPid: 62564, exe: 'C:\\h\\DeepSeek Harness.exe'},
  });
  assert.equal(plan.mode, 'helper');
  assert.equal(plan.source, 'port');
  assert.equal(plan.host.pid, 372);
  assert.equal(plan.main.pid, 62564);
});

test('枚举器自己不会被当成 DSH',()=>{
  const enumerator={
    pid:9001,
    name:'WindowsPowerShell',
    command:'powershell.exe -NoProfile -Command $p=Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like "*dsh-desktop-host*" }',
  };
  assert.equal(isDshProcess(enumerator),false);
  assert.equal(isDshProcess({pid:9002,name:'pwsh.exe',command:'pwsh -c "dsh-desktop-host"'}),false);
});

test('Electron 子进程被认作 DSH 但不能当启动模板',()=>{
  const exe='C:\\h\\DeepSeek Harness.exe';
  const renderer={pid:2,name:'DeepSeek Harness.exe',exe,command:`"${exe}" --type=renderer --app-path=C:\\h\\resources\\app.asar`};
  const runner={pid:3,name:'DeepSeek Harness.exe',exe,command:`"${exe}" C:\\x\\dsh-subprocess-local\\lib\\runner.js -- powershell.exe -Command 1`};
  const main={pid:1,name:'DeepSeek Harness.exe',exe,command:`"${exe}"`};
  assert.equal(isDshProcess(renderer),true);
  assert.equal(isChildProcess(renderer),true);
  assert.equal(isChildProcess(runner),true);
  assert.equal(isChildProcess(main),false);
  // CIM 返回顺序任意：渲染进程排第一时，也必须挑到主进程
  assert.equal(pickLaunchTarget([renderer,runner,main]).pid,1);
  // 只有子进程在（主进程刚好没枚举到）：仍然要能拿到 exe，否则会把 DSH 停在关闭状态。
  // 但**绝不能**把子进程的参数当启动模板，所以参数必须清空。
  const fallback = pickLaunchTarget([runner,renderer]);
  assert.equal(fallback.exe,exe);
  assert.deepEqual(fallback.args,[]);
  assert.equal(fallback.command,'');
  assert.equal(pickLaunchTarget([]),null);
});

test('控制面：无授权拒绝、授权后有进度、限流生效',async()=>{
  const dsh=await fakeDsh();
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'pal-restart-'));
  const service=createRestartService({
    directory,
    getTargetPort:()=>dsh.port,
    findDshPort:async()=>null,
    dryRun:true,
    log:()=>{},
  });
  const control=await startControl(service);
  try{
    // 1) 没有 Cookie：必须 401，且要和「带了但不认」区分开
    const denied=await call(control.port,{method:'POST',path:'/pal-control/restart',headers:{'content-length':'0'}});
    assert.equal(denied.status,401);
    assert.equal(JSON.parse(denied.body).error,'no-cookie');

    // 2) 伪造 Cookie（DSH 会回 401）：同样拒绝 —— 鉴权判据是 DSH，不是我们自己猜
    const forged=await call(control.port,{method:'POST',path:'/pal-control/restart',headers:{cookie:'dsh_pair=bogus','content-length':'0'}});
    assert.equal(forged.status,401);
    assert.equal(JSON.parse(forged.body).error,'auth-required');

    // 3) 真 Cookie：202 + runId
    const accepted=await call(control.port,{method:'POST',path:'/pal-control/restart',headers:{cookie:'dsh_pair=good','content-length':'0'}});
    assert.equal(accepted.status,202);
    const payload=JSON.parse(accepted.body);
    assert.equal(payload.ok,true);
    assert.match(payload.runId,/^[0-9a-f]{32}$/);

    // 4) 进度流：阶段必须按序覆盖 accepted→stopping→stopped→launching→listening→ready→done
    const events=await waitEvents(control.port,payload.runId);
    const phases=events.map(event=>event.phase);
    assert.equal(phases[0],'accepted');
    assert.equal(phases.at(-1),'done');
    for(const expected of ['stopping','stopped','launching','listening','ready'])assert.ok(phases.includes(expected),`缺少阶段 ${expected}`);
    assert.ok(events.every(event=>event.runId===payload.runId));

    // 5) 进度必须落盘（网关自己可能被看门狗重启，历史不能在内存里丢）
    const saved=JSON.parse(await fs.readFile(path.join(directory,'restart-progress.json'),'utf8'));
    assert.equal(saved.phase,'done');
    assert.equal(saved.steps.at(-1).phase,'done');

    // 6) 限流：紧接着第二次必须 429
    const limited=await call(control.port,{method:'POST',path:'/pal-control/restart',headers:{cookie:'dsh_pair=good','content-length':'0'}});
    assert.equal(limited.status,429);
    assert.equal(JSON.parse(limited.body).error,'rate-limited');

    // 7) 未知 runId 取进度：404（runId 就是能力凭据，猜不到就看不到）
    const unknown=await call(control.port,{path:'/pal-control/events?run=deadbeef'});
    assert.equal(unknown.status,404);

    // 8) status：带 runId 可读，不带且无 Cookie 必须 401
    const statusOk=await call(control.port,{path:`/pal-control/status?run=${payload.runId}`});
    assert.equal(statusOk.status,200);
    assert.equal(JSON.parse(statusOk.body).run.phase,'done');
    const statusDenied=await call(control.port,{path:'/pal-control/status'});
    assert.equal(statusDenied.status,401);
  }finally{
    control.server.close();dsh.server.close();
    await fs.rm(directory,{recursive:true,force:true});
  }
});
