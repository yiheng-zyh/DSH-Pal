import test from 'node:test';
import assert from 'node:assert/strict';
import {
 diskRates,parseDiskStats,parseNvidiaSmi,parseProcStat,parseProcStatus,
 processCpuPercents,wholeDeviceName,createLinuxMonitor,
} from './performance-linux.mjs';

/** 造一行 /proc/diskstats：major minor name 读完成 读合并 读扇区 读耗时 写完成 写合并 写扇区 写耗时 在飞 忙耗时 加权 */
const diskLine=(name,{read=2000,written=24,io=1000}={})=>`8 0 ${name} 100 0 ${read} 100 50 0 ${written} 5 0 ${io} 0`;

test('总览盘按整盘过滤：loop/ram/分区都不计',()=>{
 assert.equal(wholeDeviceName('sda'),true);
 assert.equal(wholeDeviceName('nvme0n1'),true);
 assert.equal(wholeDeviceName('loop0'),false);
 assert.equal(wholeDeviceName('ram3'),false);
 assert.equal(wholeDeviceName('sr0'),false);
 assert.equal(wholeDeviceName('dm-0'),false);
 const parsed=parseDiskStats([
  diskLine('sda',{io:1000}),
  diskLine('sda1',{io:999}),
  diskLine('loop0',{io:5}),
  diskLine('nvme0n1p2',{io:7}),
 ].join('\n'));
 assert.deepEqual([...parsed.keys()],['sda']);
 assert.deepEqual(parsed.get('sda'),{ioMs:1000,sectorsRead:2000,sectorsWritten:24});
 // 有 /sys/block 白名单时同样只认整盘
 const allowed=parseDiskStats(diskLine('sda')+'\n'+diskLine('sda1'),['sda']);
 assert.deepEqual([...allowed.keys()],['sda']);
});

test('磁盘速率与 Windows 同口径：busy% + 字节/秒',()=>{
 const before=parseDiskStats([diskLine('sda',{io:1000}),diskLine('sdb',{io:500,read:0,written:0})].join('\n'));
 const after=parseDiskStats([diskLine('sda',{io:1500,read:4000,written:40}),diskLine('sdb',{io:1500,read:0,written:0})].join('\n'));
 const rate=diskRates(before,after,1000);
 assert.equal(rate.active,100);           // sda 增量 500ms/1000ms、sdb 1000ms/1000ms → 取最忙那块
 assert.equal(rate.read,2000*512);        // (4000-2000) 扇区 × 512 ÷ 1s
 assert.equal(rate.write,16*512);         // (40-24) 扇区 × 512 ÷ 1s
 assert.deepEqual(diskRates(null,after,1000),{active:null,read:null,write:null});
 assert.deepEqual(diskRates(before,after,0),{active:null,read:null,write:null});
});

test('/proc/<pid>/stat 从最后一个右括号断开（进程名可含空格与括号）',()=>{
 // pid (comm) state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime ...
 const stat=parseProcStat('4242 (vlc worker (x86)) S 1 4242 4242 0 -1 4194304 100 0 0 0 30 45 0 0 20 0 7 0 98765 0');
 assert.equal(stat.pid,4242);
 assert.equal(stat.name,'vlc worker (x86)');
 assert.equal(stat.ticks,75);   // utime 30 + stime 45
 assert.equal(stat.startTime,98765);
 assert.equal(parseProcStat('garbage'),null);
});

test('/proc/<pid>/status 取名字与常驻内存（kB → 字节）',()=>{
 const status='Name:\tnode\nState:\tS (sleeping)\nVmRSS:\t  20480 kB\nThreads:\t6\n';
 assert.deepEqual(parseProcStatus(status),{name:'node',rssBytes:20480*1024});
 assert.deepEqual(parseProcStatus('Name:\tzombie\n'),{name:'zombie',rssBytes:null});
});

test('进程 CPU 按核数归一化并夹在 0-100',()=>{
 const previous=new Map([['1:10',0],['2:20',500],['3:30',100]]);
 const next=new Map([['1:10',100],['2:20',500],['3:30',130]]);
 const percents=processCpuPercents(previous,next,1000,4); // 容量 1s×100Hz×4 核 = 400 滴答
 assert.equal(percents.get('1:10'),25);
 assert.equal(percents.get('2:20'),0);
 assert.equal(percents.get('3:30'),7.5);
 assert.equal(processCpuPercents(previous,next,0,4).size,0);
});

test('nvidia-smi 输出解析：[N/A] 与缺失字段变 null，名字含逗号不串位',()=>{
 const gpus=parseNvidiaSmi([
  '0, NVIDIA GeForce RTX 4060, 37, 8188, 2048',
  '1, Tesla T4, [N/A], 15360, [N/A]',
  '2, Odd, Name, 12, 4096, 1024',
  '',
 ].join('\n'));
 assert.equal(gpus.length,3);
 assert.deepEqual(gpus[0],{id:'nvidia_0',name:'NVIDIA GeForce RTX 4060',load:37,dedicatedUsed:2048*1048576,dedicatedTotal:8188*1048576});
 assert.deepEqual(gpus[1],{id:'nvidia_1',name:'Tesla T4',load:null,dedicatedUsed:null,dedicatedTotal:15360*1048576});
 assert.equal(gpus[2].name,'Odd, Name');
 assert.equal(gpus[2].dedicatedUsed,1024*1048576);
 assert.deepEqual(parseNvidiaSmi('NVIDIA-SMI has failed'),[]);
});

/** 假 /proc：读文件、列目录、跑 nvidia-smi 全部注入，不需要真 Linux。 */
function fakeHost({io=1000,nvidia=true,clock}={}) {
 const files=new Map();
 files.set('/proc/diskstats',[diskLine('sda',{io}),diskLine('loop0',{io:0})].join('\n'));
 files.set('/proc/1/stat','111 (systemd) S 1 111 111 0 -1 0 1 0 0 0 10 5 0 0 20 0 1 0 1000 0');
 files.set('/proc/1/status','Name:\tsystemd\nVmRSS:\t  8192 kB\n');
 files.set('/proc/2/stat','222 (node) S 1 222 222 0 -1 0 1 0 0 0 40 10 0 0 20 0 1 0 2000 0');
 files.set('/proc/2/status','Name:\tnode\nVmRSS:\t 102400 kB\n');
 return {
  files,
  readFile:async (file)=>{ if(!files.has(file))throw Object.assign(Error('ENOENT'),{code:'ENOENT'}); return files.get(file); },
  readdir:async (dir)=>dir==='/proc'?['1','2','self','uptime']:dir==='/sys/block'?['sda','loop0']:[],
  execFileImpl:async (cmd)=>{ if(!nvidia||cmd!=='nvidia-smi')throw Error('spawn nvidia-smi ENOENT'); return {stdout:'0, NVIDIA GeForce RTX 4060, 42, 8188, 2048\n'}; },
  cpus:()=>[{times:{user:100,idle:900,nice:0,sys:0,irq:0}},{times:{user:100,idle:900,nice:0,sys:0,irq:0}}],
  totalmem:()=>16*1024*1024*1024,
  freemem:()=>4*1024*1024*1024,
  clock,
 };
}

test('采集器：warming → ok，字段与 Windows 同构；GPU 缺失时如实报 unavailable',async()=>{
 const host=fakeHost({});
 const monitor=createLinuxMonitor({...host,now:()=>0});
 assert.equal(monitor.snapshot().status,'warming');
 await new Promise((resolve)=>setTimeout(resolve,120));
 const frame=monitor.snapshot({includeHistory:true});
 assert.equal(frame.status,'ok');
 assert.equal(frame.schema,1);
 assert.equal(frame.memoryUsed,12*1024*1024*1024);
 assert.equal(frame.memoryTotal,16*1024*1024*1024);
 assert.equal(frame.gpuStatus,'ok');
 assert.equal(frame.gpus.length,1);
 assert.equal(frame.gpus[0].id,'nvidia_0');
 // 第一帧还没有上一份 diskstats 可比，磁盘三项如实为 null（客户端按「—」显示）
 assert.equal(frame.diskActive,null);
 assert.equal(frame.diskRead,null);
 assert.equal(frame.processes.length,2);
 assert.equal(frame.processes[0].name,'node');  // 按内存降序
 assert.equal(frame.processes[0].memory,102400*1024);
 assert.equal(frame.processCount,2);
 assert.equal(frame.history.length,1);
 assert.equal('history' in monitor.snapshot({includeHistory:false}),false);
 assert.equal(monitor.snapshot({includeProcesses:false}).processes,undefined);
 assert.equal(monitor.snapshot({includeProcesses:'top'}).processes.length,2);
 monitor.close();
});

test('采集器：没有 nvidia-smi 时不报错，gpus 为空数组',async()=>{
 const monitor=createLinuxMonitor({...fakeHost({nvidia:false}),now:()=>0});
 monitor.snapshot();
 await new Promise((resolve)=>setTimeout(resolve,120));
 const frame=monitor.snapshot();
 assert.deepEqual(frame.gpus,[]);
 assert.equal(frame.gpuStatus,'unavailable');
 assert.equal(frame.status,'ok');
 monitor.close();
});

test('采集器：长时间无新样本后自报 stale，不假装还在采',async()=>{
 let clock=0;
 const monitor=createLinuxMonitor({...fakeHost({}),now:()=>clock});
 monitor.snapshot();
 await new Promise((resolve)=>setTimeout(resolve,120));
 assert.equal(monitor.snapshot().status,'ok');
 clock=60000;                     // 超过 12000ms fresh 窗口，也没有停止循环（>30000 才停）
 const stale=monitor.snapshot();
 assert.equal(stale.status,'stale');
 assert.match(stale.message,/最后一次数据/);
 monitor.close();
});
