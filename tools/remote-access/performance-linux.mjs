/**
 * Linux 电脑性能采集（/proc + os 统计，GPU 只在 nvidia-smi 可用时上报）。
 *
 * 输出的 JSON 与 Windows 采集器（`performance.mjs` + `performance-sampler.ps1`）
 * 完全同构：`schema:1`，字段 `cpu`(0-100)、`memoryUsed`/`memoryTotal`(字节)、
 * `gpus[{id,name,load,dedicatedUsed,dedicatedTotal}]`、`processes[{identity,pid,name,cpu,memory}]`、
 * `diskActive`(0-100)、`diskRead`/`diskWrite`(字节/秒)、`time`(毫秒)。
 * Android 侧 `ComputerPerformance.kt` 不认识新字段就忽略，所以这里不能少字段、也不该多语义。
 *
 * 单位对齐依据（照抄 Windows 的口径，客户端才不会把 GB 当 MB 显示）：
 *   - `\PhysicalDisk(*)\% Idle Time` → 这里取所有整盘里最忙的那块盘的 busy%
 *   - `\PhysicalDisk(_Total)\Disk Read Bytes/sec` → 512 字节/扇区 × 扇区增量 ÷ 间隔秒
 *   - 进程 `WorkingSet64` → `/proc/<pid>/status` 的 VmRSS（kB → 字节）
 *   - 进程 cpu% 在 Windows 是「除以核数后 0-100」，这里用同样的归一化
 *
 * 解析函数全部是「字符串进、对象出」的纯函数，Windows 开发机上也能用假 /proc 数据自测
 * （见 `test-performance-linux.mjs`）。
 *
 * @module remote-access/performance-linux
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';

/** Linux USER_HZ 恒为 100（内核导出 /proc 的时钟滴答频率，与 CONFIG_HZ 无关）。 */
export const USER_HZ = 100;
/** /proc/diskstats 的扇区固定按 512 字节折算。 */
export const SECTOR_BYTES = 512;
/** 帧间隔可选值，与 Windows 的 500/1000/2000 保持一致。 */
export const INTERVALS = [500, 1000, 2000];
/** 超过这个时长没有新样本就报 stale（客户端 fresh 判定是 12000ms）。 */
const STALE_MS = 12000;
/** 进程列表刷新节奏，与 Windows 的慢速查询一致。 */
const PROCESS_INTERVAL_MS = 3000;
/** nvidia-smi 刷新节奏：它要起进程，别跟着 500ms 帧跑。 */
const GPU_INTERVAL_MS = 2000;
/** 没人看的时候停表，避免空转。 */
const IDLE_STOP_MS = 30000;
/** 历史帧上限，与 Windows 相同。 */
const HISTORY_LIMIT = 120;
/** 进程列表上限，与客户端解析上限一致。 */
const PROCESS_LIMIT = 1024;
/** `top` 模式下 CPU / 内存各取前几名。 */
const TOP_COUNT = 5;

/** 整盘名字过滤：loop/ram/zram/fd/sr 是虚拟或光驱设备，dm- 是上层映射（会和下层重复计数）。 */
export function wholeDeviceName(name) {
  return !/^(loop|ram|zram|fd\d*|sr\d+|dm-)/.test(name);
}

/**
 * 解析 /proc/diskstats。
 * 每行格式：major minor name 读完成 读合并 读扇区 读耗时 写完成 写合并 写扇区 写耗时 在飞 IO 忙耗时 加权忙耗时
 *
 * @param {string} text 文件内容
 * @param {Iterable<string>|null} [allowed] 允许统计的设备名（取自 /sys/block）；null 表示用内置启发式
 * @returns {Map<string,{ioMs:number,sectorsRead:number,sectorsWritten:number}>}
 */
export function parseDiskStats(text, allowed = null) {
  const names = allowed ? new Set([...allowed].filter(wholeDeviceName)) : null;
  const out = new Map();
  for (const line of String(text ?? '').split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 14) continue;
    const name = parts[2];
    // 没有 /sys/block 时退回启发式：跳过虚拟设备，也跳过分区（sda1 / nvme0n1p2 / vda1）。
    if (names ? !names.has(name) : !wholeDeviceName(name) || /^(sd[a-z]+|nvme\d+n\d+|vd[a-z]+|xvd[a-z]+|hd[a-z]+)p?\d+$/.test(name)) continue;
    const sectorsRead = Number(parts[5]);
    const sectorsWritten = Number(parts[9]);
    const ioMs = Number(parts[12]);
    if (![sectorsRead, sectorsWritten, ioMs].every(Number.isFinite)) continue;
    out.set(name, { ioMs, sectorsRead, sectorsWritten });
  }
  return out;
}

/**
 * 用两次 /proc/diskstats 采样算磁盘指标。
 * @returns {{active:number|null,read:number|null,write:number|null}} active 0-100，read/write 字节/秒
 */
export function diskRates(previous, next, dtMs) {
  if (!previous || !next || !(dtMs > 0)) return { active: null, read: null, write: null };
  const seconds = dtMs / 1000;
  let busy = 0;
  let counted = 0;
  let sectorsRead = 0;
  let sectorsWritten = 0;
  for (const [name, current] of next) {
    const before = previous.get(name);
    if (!before) continue;
    counted++;
    const deltaIo = Math.max(0, current.ioMs - before.ioMs);
    busy = Math.max(busy, Math.min(100, (deltaIo / dtMs) * 100));
    sectorsRead += Math.max(0, current.sectorsRead - before.sectorsRead);
    sectorsWritten += Math.max(0, current.sectorsWritten - before.sectorsWritten);
  }
  if (counted === 0) return { active: null, read: null, write: null };
  return {
    active: Math.round(busy * 10) / 10,
    read: Math.round((sectorsRead * SECTOR_BYTES) / seconds),
    write: Math.round((sectorsWritten * SECTOR_BYTES) / seconds),
  };
}

/**
 * 解析 /proc/<pid>/stat。进程名可能含空格和括号，所以取**最后一个** `)` 断开。
 * @returns {{pid:number,name:string,ticks:number,startTime:number,threads:number}|null}
 */
export function parseProcStat(text) {
  const source = String(text ?? '');
  const open = source.indexOf('(');
  const close = source.lastIndexOf(')');
  if (open < 0 || close <= open) return null;
  const pid = Number(source.slice(0, open).trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const name = source.slice(open + 1, close);
  // `)` 之后从 state（第 3 字段）开始：utime 是第 14 字段 → tail[11]，stime 第 15 → tail[12]。
  const tail = source.slice(close + 1).trim().split(/\s+/);
  if (tail.length < 20) return null;
  const utime = Number(tail[11]);
  const stime = Number(tail[12]);
  const startTime = Number(tail[19]);
  if (![utime, stime, startTime].every(Number.isFinite)) return null;
  return { pid, name, ticks: utime + stime, startTime, threads: Number(tail[17]) || 0 };
}

/**
 * 解析 /proc/<pid>/status 里的名字与常驻内存。
 * @returns {{name:string,rssBytes:number|null}}
 */
export function parseProcStatus(text) {
  const source = String(text ?? '');
  const name = /^Name:\s*(.+)$/m.exec(source);
  const rss = /^VmRSS:\s*(\d+)\s*kB$/m.exec(source);
  return {
    name: name ? name[1].trim() : '',
    rssBytes: rss ? Number(rss[1]) * 1024 : null,
  };
}

/** nvidia-smi 的 `[N/A]` / `[Not Supported]` / 空值统一当 null。 */
function smiNumber(value) {
  const number = Number(String(value ?? '').trim());
  return Number.isFinite(number) && number >= 0 ? number : null;
}

/**
 * 解析 `nvidia-smi --query-gpu=index,name,utilization.gpu,memory.total,memory.used --format=csv,noheader,nounits`。
 * 没有 shared 概念，`sharedUsed`/`sharedTotal` 直接不出现（客户端读到缺失即 null）。
 * @returns {Array<{id:string,name:string,load:number|null,dedicatedUsed:number|null,dedicatedTotal:number|null}>}
 */
export function parseNvidiaSmi(text) {
  const gpus = [];
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // 名字里本身可能有逗号之外的分隔符，按「第 1 段是序号、第 5 段是已用显存」从两端取，中间整段当名字。
    const fields = trimmed.split(',').map((part) => part.trim());
    if (fields.length < 5) continue;
    const index = Number(fields[0]);
    if (!Number.isInteger(index) || index < 0) continue;
    const name = fields.slice(1, fields.length - 3).join(', ').trim();
    if (!name) continue;
    const load = smiNumber(fields[fields.length - 3]);
    const totalMiB = smiNumber(fields[fields.length - 2]);
    const usedMiB = smiNumber(fields[fields.length - 1]);
    gpus.push({
      id: `nvidia_${index}`,
      name,
      load: load === null ? null : Math.min(100, load),
      dedicatedUsed: usedMiB === null ? null : usedMiB * 1024 * 1024,
      dedicatedTotal: totalMiB === null ? null : totalMiB * 1024 * 1024,
    });
  }
  return gpus;
}

/**
 * 用两次进程快照算每个进程的 CPU 占用（除核数归一化到 0-100，与 Windows 一致）。
 * @param {Map<string,number>} previous identity → 累计滴答
 * @param {Map<string,number>} next 同上
 */
export function processCpuPercents(previous, next, dtMs, cpuCount) {
  const out = new Map();
  if (!previous || !(dtMs > 0) || !(cpuCount > 0)) return out;
  const capacity = (dtMs / 1000) * USER_HZ * cpuCount;
  for (const [identity, ticks] of next) {
    const before = previous.get(identity);
    if (before === undefined) continue;
    const delta = ticks - before;
    if (delta < 0) continue;
    out.set(identity, Math.min(100, (delta / capacity) * 100));
  }
  return out;
}

/** 与 performance.mjs 里同名逻辑一致；不能反向 import（performance.mjs 会 import 本文件，会成环）。 */
function cpuTimes(cpus) {
  return cpus.reduce((acc, cpu) => ({
    idle: acc.idle + cpu.times.idle,
    total: acc.total + Object.values(cpu.times).reduce((sum, value) => sum + value, 0),
  }), { idle: 0, total: 0 });
}

function cpuUsage(previous, next) {
  const total = next.total - previous.total;
  const idle = next.idle - previous.idle;
  if (!(total > 0) || idle < 0) return null;
  return Math.min(100, Math.max(0, (1 - idle / total) * 100));
}

function pickProcesses(mode, list) {
  if (mode === false || mode === undefined || mode === null || mode === 0 || mode === '0') return undefined;
  if (!Array.isArray(list)) return undefined;
  if (mode === 'top') {
    const byCpu = [...list].sort((a, b) => (b.cpu ?? -1) - (a.cpu ?? -1)).slice(0, TOP_COUNT);
    const byMemory = [...list].sort((a, b) => (b.memory ?? -1) - (a.memory ?? -1)).slice(0, TOP_COUNT);
    const seen = new Set();
    return [...byCpu, ...byMemory].filter((item) => (seen.has(item.identity) ? false : seen.add(item.identity)));
  }
  return list;
}

/**
 * 创建 Linux 性能采集器。接口与 `performance.mjs` 的监视器一致：
 * `snapshot({includeHistory,includeProcesses,intervalMs})` / `close()`，首帧 `warming`。
 *
 * 所有 IO 都可注入，方便在没有 /proc 的机器上跑测试。
 */
export function createLinuxMonitor({
  now = () => performance.now(),
  readFile = (file) => fs.readFile(file, 'utf8'),
  readdir = (dir) => fs.readdir(dir),
  execFileImpl = promisify(execFile),
  cpus = () => os.cpus(),
  totalmem = () => os.totalmem(),
  freemem = () => os.freemem(),
} = {}) {
  const instance = randomUUID();
  let running = false;
  let interval = 1000;
  let latest = null;
  let history = [];
  let lastPoll = now();
  let lastError = '';
  let failures = 0;
  let timer = null;
  let resume = null;
  let previousCpu = null;
  let previousDisk = null;
  let previousDiskAt = 0;
  let processes = [];
  let processTicks = new Map();
  let processAt = 0;
  let gpus = [];
  let gpuState = 'unavailable';
  let gpuAt = 0;

  function sleep(ms) {
    return new Promise((resolve) => {
      resume = resolve;
      timer = setTimeout(() => {
        timer = null;
        resume = null;
        resolve();
      }, ms);
      timer.unref?.();
    });
  }

  function wake() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    const resolve = resume;
    resume = null;
    resolve?.();
  }

  async function diskSample(time) {
    let allowed = null;
    try {
      // /sys/block 只列整盘，最可靠；读不到时退回名字启发式。
      allowed = (await readdir('/sys/block')).filter(wholeDeviceName);
    } catch { allowed = null; }
    const parsed = parseDiskStats(await readFile('/proc/diskstats'), allowed);
    const rate = diskRates(previousDisk, parsed, time - previousDiskAt);
    previousDisk = parsed;
    previousDiskAt = time;
    return rate;
  }

  async function processSample() {
    const entries = await readdir('/proc');
    const ticks = new Map();
    const list = [];
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const stat = parseProcStat(await readFile(`/proc/${entry}/stat`));
        if (!stat) continue;
        let name = stat.name;
        let rssBytes = null;
        try {
          const status = parseProcStatus(await readFile(`/proc/${entry}/status`));
          if (status.name) name = status.name;
          rssBytes = status.rssBytes;
        } catch { /* 进程在扫描期间退出是常态 */ }
        const identity = `${stat.pid}:${stat.startTime}`;
        ticks.set(identity, stat.ticks);
        list.push({
          identity,
          pid: stat.pid,
          name,
          cpu: null,
          gpu: null,
          memory: rssBytes,
          dedicated: null,
          shared: null,
        });
      } catch { /* 同上：读不到的进程直接跳过，不报错 */ }
    }
    list.sort((a, b) => (b.memory ?? -1) - (a.memory ?? -1));
    return { list: list.slice(0, PROCESS_LIMIT), ticks };
  }

  async function gpuSample(time) {
    try {
      const { stdout } = await execFileImpl('nvidia-smi', [
        '--query-gpu=index,name,utilization.gpu,memory.total,memory.used',
        '--format=csv,noheader,nounits',
      ], { timeout: 3000, maxBuffer: 1024 * 1024, windowsHide: true });
      gpus = parseNvidiaSmi(String(stdout ?? ''));
      gpuState = 'ok';
    } catch {
      gpus = [];
      gpuState = 'unavailable';
    }
    gpuAt = time;
  }

  async function sample() {
    const time = Date.now();
    const cpuList = cpus();
    const sampleCpu = cpuTimes(cpuList);
    const cpu = previousCpu ? cpuUsage(previousCpu, sampleCpu) : null;
    previousCpu = sampleCpu;
    const cpuCount = cpuList.length || 1;
    const disk = await diskSample(time);

    if (!processAt || time - processAt >= PROCESS_INTERVAL_MS) {
      try {
        // 顺序要紧：先用「上一轮」的滴答表算百分比，再覆盖。
        const elapsed = processAt ? time - processAt : 0;
        const scanned = await processSample();
        const percents = processCpuPercents(processTicks, scanned.ticks, elapsed, cpuCount);
        processes = scanned.list.map((item) => {
          const value = percents.get(item.identity);
          return value === undefined ? item : { ...item, cpu: Math.round(value * 10) / 10 };
        });
        processTicks = scanned.ticks;
        processAt = time;
      } catch { /* 扫描失败就留着上一轮列表，等下一次 */ }
    }

    if (!gpuAt || time - gpuAt >= GPU_INTERVAL_MS) await gpuSample(time);

    const total = totalmem();
    const used = Math.max(0, total - freemem());
    return {
      schema: 1,
      time,
      instance,
      cpu: cpu === null ? null : Math.round(cpu * 10) / 10,
      memoryUsed: used,
      memoryTotal: total,
      gpus: gpus.map((gpu) => ({ ...gpu })),
      processes: processes.map((item) => ({ ...item })),
      processCount: processes.length,
      processTime: processAt || null,
      diskActive: disk.active,
      diskRead: disk.read,
      diskWrite: disk.write,
      gpuStatus: gpuState,
      receivedAt: now(),
    };
  }

  async function loop() {
    while (running) {
      const started = now();
      try {
        const frame = await sample();
        if (!running) return;
        latest = frame;
        failures = 0;
        lastError = '';
        history = [...history, {
          time: frame.time,
          cpu: frame.cpu,
          memory: frame.memoryTotal > 0 ? (frame.memoryUsed / frame.memoryTotal) * 100 : null,
          gpus: frame.gpus,
        }].slice(-HISTORY_LIMIT);
      } catch (error) {
        failures++;
        lastError = String(error?.message ?? error).slice(0, 120);
      }
      if (!running) return;
      if (now() - lastPoll > IDLE_STOP_MS) {
        running = false;
        return;
      }
      const wait = Math.max(50, interval - (now() - started));
      await sleep(wait);
    }
  }

  function start() {
    if (running) return;
    running = true;
    latest = null;
    history = [];
    failures = 0;
    lastError = '';
    previousCpu = null;
    previousDisk = null;
    previousDiskAt = 0;
    processes = [];
    processTicks = new Map();
    processAt = 0;
    gpus = [];
    gpuState = 'unavailable';
    gpuAt = 0;
    lastPoll = now();
    void loop();
  }

  function snapshot({ includeHistory = true, includeProcesses = true, intervalMs = 1000 } = {}) {
    lastPoll = now();
    interval = INTERVALS.includes(intervalMs) ? intervalMs : 1000;
    start();
    if (!latest) {
      if (failures > 0) {
        return { schema: 1, status: 'stale', message: `电脑性能采集失败（${lastError || '无法读取 /proc'}）` };
      }
      return { schema: 1, status: 'warming', message: '正在读取电脑性能，请稍候…' };
    }
    const stale = now() - latest.receivedAt > STALE_MS;
    const frame = { ...latest, status: stale ? 'stale' : 'ok' };
    if (stale) frame.message = `电脑性能采集暂停（${lastError || '采样未推进'}），下方为最后一次数据`;
    const picked = pickProcesses(includeProcesses, frame.processes);
    if (picked === undefined) delete frame.processes;
    else frame.processes = picked;
    if (includeHistory) frame.history = [...history];
    return frame;
  }

  function close() {
    running = false;
    wake();
  }

  return { snapshot, close };
}
