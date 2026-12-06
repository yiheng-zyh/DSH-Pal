import http from 'node:http';

/**
 * 在容器里重启 DSH：走 Docker Engine API（unix socket），**不需要 docker CLI**。
 *
 * 为什么不在容器里 taskkill：容器里看到的只有自己那点进程，DSH 在**另一个容器**里，
 * 杀了也没用。NAS 上的形态就是这样 —— `dsh-pal-frpc` 用 `network_mode: container:`
 * 共享 `deepseek-harness` 的网络命名空间，所以网关只要连得上 unix socket，
 * 就能 `POST /containers/<名字>/stop` + `/start`，效果等同于「重启电脑端」。
 *
 * 这里的 IO 接口与进程模式（`restart-service.mjs` 里的 windowsIo/posixIo）保持一致：
 *   list()            → [{pid, name, exe, command}]，容器模式下 pid 用容器 id 的哈希替身
 *   terminate(name)   → stop
 *   launch(name, [])  → start
 * 参数名仍然叫 pid/exe 是为了不改调用方；容器模式下它的含义是「容器标识」。
 */

/**
 * 极简 Engine API 客户端：一个请求一次连接，短超时，失败绝不静默。
 *
 * 连接方式二选一：`socketPath`（生产：unix socket）或 `host`/`port`（测试用 TCP ——
 * Windows 上不能直接 listen 一个文件路径当 unix socket，测试只能用回环 TCP）。
 */
export function dockerRequest(connection, { method = 'GET', path, timeoutMs = 20000 } = {}) {
  const options = connection && connection.socketPath
    ? {socketPath: connection.socketPath}
    : {host: connection?.host || '127.0.0.1', port: connection?.port};
  return new Promise((resolve, reject) => {
    const req = http.request({...options, path, method, timeout: timeoutMs}, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode || 0, body });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => { req.destroy(Error('docker api timeout')); });
    req.on('error', reject);
    req.end();
  });
}

/** 把容器名里不安全的字符剔掉，避免拼出奇怪的 URL 路径。 */
export function safeContainerName(name) {
  const text = String(name || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(text)) throw Error(`容器名不合法：${text || '(空)'}`);
  return text;
}

/**
 * @param {object} options
 * @param {string} [options.socketPath] Docker socket 路径（默认 /var/run/docker.sock）
 * @param {string} options.container 要被重启的容器名
 * @param {(message:string)=>void} [options.log]
 */
export function createDockerIo({ socketPath, host, port, container, log = () => {} } = {}) {
  const connection = socketPath ? {socketPath} : {host, port};
  const name = safeContainerName(container);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  async function inspect() {
    const result = await dockerRequest(connection, { path: `/containers/${encodeURIComponent(name)}/json` });
    if (result.status === 404) return null;
    if (result.status >= 400) throw Error(`docker inspect ${result.status}: ${result.body.slice(0, 200)}`);
    return JSON.parse(result.body);
  }

  return {
    /** 容器存在就返回一条记录，不存在返回空数组（state 停机也算存在，但不算 running）。 */
    async list() {
      const info = await inspect();
      if (!info || info.State?.Running !== true) return [];
      return [{
        pid: Number(info.Id?.slice(0, 8).replace(/[^0-9a-f]/gi, '')) || 1,
        containerId: info.Id,
        name: String(info.Name || name).replace(/^\//, ''),
        exe: String(info.Config?.Image || ''),
        command: String(info.Path || '') + ' ' + (info.Args || []).join(' '),
      }];
    },
    async terminate() {
      // t=10：给 DSH 十秒收尾，和 Windows 上 taskkill 的体感一致。
      const result = await dockerRequest(connection, { method: 'POST', path: `/containers/${encodeURIComponent(name)}/stop?t=10` });
      // 304 = 本来就不在跑，对「重启」来说是可接受的幂等结果。
      if (result.status >= 400) throw Error(`docker stop ${result.status}: ${result.body.slice(0, 200)}`);
      log(`restart: 容器 ${name} 已停止`);
    },
    async launch() {
      const result = await dockerRequest(connection, { method: 'POST', path: `/containers/${encodeURIComponent(name)}/start` });
      // 304 = 已经在跑
      if (result.status >= 400) throw Error(`docker start ${result.status}: ${result.body.slice(0, 200)}`);
      log(`restart: 容器 ${name} 已启动`);
    },
    /** 容器模式下的就绪判定：等容器 Running，再交给调用方的端口探测。 */
    async waitRunning(timeoutMs = 60000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const info = await inspect().catch(() => null);
        if (info?.State?.Running === true) return true;
        await sleep(800);
      }
      return false;
    },
  };
}

/** 当前是不是跑在容器里（用来决定默认重启方式）。 */
export function insideContainer(env = process.env) {
  return env.PAL_RESTART_MODE === 'docker' || Boolean(env.PAL_RESTART_CONTAINER) || env.container === 'docker';
}
