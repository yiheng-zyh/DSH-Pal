/**
 * 网关「我是不是最新版」——只读判断，不下载、不替换、不重启。
 *
 * ── 版本真相源为什么是 version.json 而不是 npm/GitHub Releases ──
 * 本工具**不发布到 npm**（package.json 是 `"private": true`），所以没有
 * `npm view` 这条路。GitHub 的 `releases/latest` 也不行：那是 **App** 的发布号
 * （v0.1.x），和工具版本是两套编号 —— 拿它比对会让网关永远"有新版本"或者
 * 永远"没新版本"，两种情况都查不出原因（插件侧 2026-11-07 踩过同一个坑）。
 *
 * 所以仓库里带一个 `version.json`：
 *   { tool, version, commit, builtAt, files: { "gateway.mjs": "<sha256>", ... } }
 *
 * **version.json 里的 files 才是真正的更新依据**：版本号只决定「要不要去看」，
 * 每个文件的 sha256 才决定「到底换哪几个文件」。这样即使有人忘了 bump 版本号，
 * commit 不同、文件哈希不同，更新依然会被触发（见 hasUpdate 的另一条分支）。
 *
 * ── 为什么要三个镜像并发 ──
 * 本机实测（2026-11-07，插件侧同样三个源）：jsDelivr 8 秒超时不可用，
 * raw.githubusercontent 715ms，gh-proxy 2.9s。顺序降级会让不可用的源
 * 把每次检查都拖满超时；并发取最快那个，最坏情况仍只是一个超时。
 *
 * @module remote-access/update-check
 */
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

/** 本工具目录（lib 们所在目录）。 */
export const TOOL_ROOT = fileURLToPath(new URL('.', import.meta.url));

/** 版本清单文件名（随发布生成，见 make-version.mjs）。 */
export const MANIFEST_FILE = 'version.json';

/**
 * 清单里的工具标识。远端清单若不是本工具的，一律当"不合法"——
 * 仓库里还有 App、插件等别的发布物，拿错清单去比对是最难查的一类错误。
 */
export const TOOL_ID = 'dsh-pal-remote-access';

/** 单个镜像的超时。国内 6 秒拿不到就换下一个，不让面板/定时器卡住。 */
const TIMEOUT_MS = 6000;

/**
 * 清单镜像，按「国内可达性 + 已知可用性」排序。
 * 三者下面必须有同名 `version.json`，否则改了一边会表现为"更新永远失败"。
 *
 * `PAL_UPDATE_MIRROR` 是**调试与私有部署**用的覆盖：只填一个 base（不要尾斜杠），
 * 例如本地起一个静态目录做端到端验证，或自建内网镜像。
 * 它必须能整段替换默认源——否则自建镜像永远排在公网源后面，测不到真实路径。
 */
export const DEFAULT_MIRRORS = [
  {
    id: 'raw',
    base: 'https://raw.githubusercontent.com/yiheng-zyh/DSH-Pal/main/tools/remote-access',
  },
  {
    id: 'gh-proxy',
    base: 'https://gh-proxy.com/https://raw.githubusercontent.com/yiheng-zyh/DSH-Pal/main/tools/remote-access',
  },
  {
    id: 'jsdelivr',
    base: 'https://cdn.jsdelivr.net/gh/yiheng-zyh/DSH-Pal@main/tools/remote-access',
  },
];

/** 生效的镜像列表：环境变量优先（单源），否则用默认三源。 */
export function mirrorsFromEnv(env = process.env) {
  const override = String(env.PAL_UPDATE_MIRROR ?? '').trim().replace(/\/+$/, '');
  if (!override) return DEFAULT_MIRRORS;
  return [{ id: 'override', base: override }];
}

/** 版本号粗校验：允许 `0.1.0`、`v0.1.0`、`tool-0.1.0` 三种形态。 */
const VERSION_PATTERN = /^(?:[A-Za-z][\w.-]*-)?v?\d+\.\d+\.\d+/;

/** sha256 必须是 64 位十六进制；用来挡住把别的字段（如 size）当哈希的坏清单。 */
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

/** 读本工具目录里的 version.json；不存在/损坏返回 null（不当成 0.0.0）。 */
export async function readLocalManifest(dir = TOOL_ROOT) {
  try {
    return parseManifest(JSON.parse(await fs.readFile(`${dir}/${MANIFEST_FILE}`, 'utf8')));
  } catch {
    return null;
  }
}

/** 本地版本：优先 package.json 的 version，读不到退回 version.json。 */
export async function localVersion(dir = TOOL_ROOT) {
  try {
    const parsed = JSON.parse(await fs.readFile(`${dir}/package.json`, 'utf8'));
    if (typeof parsed?.version === 'string' && VERSION_PATTERN.test(parsed.version)) return parsed.version;
  } catch {
    // 继续退回清单里的版本。
  }
  const manifest = await readLocalManifest(dir);
  return manifest?.version ?? null;
}

/**
 * 校验并规整一份清单。任何一项不合法都返回 null —— 宁可报"检查失败"，
 * 也不要拿一份半截清单去覆盖用户的文件。
 */
export function parseManifest(value) {
  if (!value || typeof value !== 'object') return null;
  if (value.tool !== TOOL_ID) return null;
  if (typeof value.version !== 'string' || !VERSION_PATTERN.test(value.version)) return null;
  const files = value.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) return null;
  const normalized = {};
  for (const [name, hash] of Object.entries(files)) {
    // 只接受裸文件名：带路径分隔符的键一律丢弃，从根上断掉路径穿越。
    if (typeof name !== 'string' || !name || /[\\/]/.test(name) || name === '.' || name === '..') return null;
    if (typeof hash !== 'string' || !SHA256_PATTERN.test(hash)) return null;
    normalized[name] = hash;
  }
  if (Object.keys(normalized).length === 0) return null;
  return {
    tool: value.tool,
    version: value.version,
    commit: typeof value.commit === 'string' ? value.commit.slice(0, 40) : null,
    builtAt: typeof value.builtAt === 'string' ? value.builtAt : null,
    files: normalized,
  };
}

/**
 * 比较两个版本号。
 *
 * 用「找第一段数字串」而不是「按 - 切分」：`tool-0.1.10` 按 `-` 切会得到
 * core=`tool`（解析成 0），于是 0.1.10 被判成比 0.1.9 旧 —— 静默失效，
 * 界面照常显示，结论是错的（插件侧 2026-11-07 的原坑，这里不重犯）。
 *
 * 预发布按 semver：`0.1.0-alpha.2 < 0.1.0`。
 * @returns 正数表示 a 更新
 */
export function compareVersions(a, b) {
  const parse = (value) => {
    const text = String(value ?? '').trim().replace(/^v/i, '');
    const match = /(\d+)(?:\.(\d+))?(?:\.(\d+))?(.*)$/.exec(text);
    if (!match) return { parts: [0, 0, 0], pre: '' };
    const parts = [match[1], match[2], match[3]].map((raw) => {
      const n = Number.parseInt(raw ?? '0', 10);
      return Number.isFinite(n) ? n : 0;
    });
    let rest = String(match[4] ?? '');
    const plus = rest.indexOf('+');
    if (plus >= 0) rest = rest.slice(0, plus);
    return { parts, pre: rest.replace(/^-/, '') };
  };
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < Math.max(left.parts.length, right.parts.length); i += 1) {
    const diff = (left.parts[i] ?? 0) - (right.parts[i] ?? 0);
    if (diff !== 0) return diff;
  }
  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  return left.pre.localeCompare(right.pre);
}

/**
 * 判断是否值得更新。
 *
 * 两条独立判据（任一成立即可）：
 *   1. 远端版本号更大；
 *   2. 版本号相同但 commit 不同 —— 兜住「改了代码忘了 bump 版本号」。
 *      没有这条，忘记 bump 就等于**所有用户永久收不到这次更新**，而且没有任何报错。
 */
export function hasUpdate(remote, local) {
  if (!remote) return false;
  if (!local || typeof local.version !== 'string') return true;
  const diff = compareVersions(remote.version, local.version);
  if (diff > 0) return true;
  if (diff < 0) return false;
  // 版本号相同：commit 不同也算更新（本地没有 commit 记录时不下这个结论）。
  if (remote.commit && local.commit && remote.commit !== local.commit) return true;
  return false;
}

/** 单个清单源的请求；失败抛出（原因交给 checkForUpdate 汇总）。 */
function attemptSource(source, fetchImpl, timeoutMs) {
  return (async () => {
    const url = `${source.base}/${MANIFEST_FILE}`;
    const response = await fetchImpl(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: 'application/json', 'user-agent': 'dsh-pal-remote-access' },
      // 更新检查必须拿新鲜内容：镜像/CDN 缓存会让"已发布"在本地看不见。
      cache: 'no-store',
    });
    if (!response.ok) throw Error(`HTTP ${response.status}`);
    const manifest = parseManifest(await response.json());
    if (!manifest) throw Error('清单不合法（tool/version/files 校验未通过）');
    return { source, manifest };
  })();
}

/**
 * 检查更新。
 *
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl] 测试注入
 * @param {{version?:string,commit?:string}|null} [options.local] 本地版本（默认读磁盘）
 * @param {Array<{id:string,base:string}>} [options.mirrors]
 * @param {number} [options.timeoutMs]
 * @param {string} [options.dir] 本地工具目录（测试用）
 */
export async function checkForUpdate({
  fetchImpl = fetch,
  local,
  mirrors = mirrorsFromEnv(),
  timeoutMs = TIMEOUT_MS,
  dir = TOOL_ROOT,
} = {}) {
  const localManifest = local === undefined ? await readLocalManifest(dir) : local;
  const localVer = local === undefined
    ? ((await localVersion(dir)) ?? localManifest?.version ?? null)
    : (local?.version ?? null);
  const failures = [];
  const controllers = [];

  const attempt = (source) => {
    const controller = new AbortController();
    controllers.push(controller);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    return attemptSource({ ...source }, fetchImpl, timeoutMs)
      .finally(() => clearTimeout(timer))
      .catch((error) => {
        failures.push(`${source.id} ${String(error?.message ?? error).slice(0, 80)}`);
        throw error;
      });
  };

  try {
    const winner = await Promise.any(mirrors.map(attempt));
    // 冠军已出，其余请求没有价值：立刻断掉，别让它们把事件循环拖到超时。
    controllers.forEach((controller) => controller.abort());
    const remote = winner.manifest;
    return {
      ok: true,
      tool: TOOL_ID,
      local: localVer,
      localCommit: localManifest?.commit ?? null,
      latest: remote.version,
      latestCommit: remote.commit,
      builtAt: remote.builtAt,
      updateAvailable: hasUpdate(remote, { version: localVer, commit: localManifest?.commit ?? null }),
      files: remote.files,
      source: winner.source.id,
      // 下载要跟着**命中清单的那个镜像**走：清单从 A 源拿到、文件却从 B 源拉，
      // 会出现「版本对得上但文件是另一份」的坑。所以 base 一并返回。
      base: winner.source.base,
      checkedAt: new Date().toISOString(),
    };
  } catch {
    return {
      ok: false,
      tool: TOOL_ID,
      local: localVer,
      localCommit: localManifest?.commit ?? null,
      error: failures.join('；') || '没有可用的清单源',
      checkedAt: new Date().toISOString(),
    };
  }
}
