/**
 * 兼容垫片 —— 保留 `windows.mjs` 这个旧路径继续可用。
 *
 * 【为什么保留而不是直接删】
 * 有四个调用方在我无法一次性改完的地方引用这个模块名：
 *   1. `run.mjs`            —— 本次已改，但历史版本 / 已发布包仍在用旧名；
 *   2. `install-client.mjs` —— 同上；
 *   3. `pal-channel-plugin/lib/index.js:29`
 *      `import { backupEncrypted } from '../../remote-access/windows.mjs'`
 *      —— **这个插件是 `link:` 依赖装进 DSH profile 的**，用户机器上可能
 *      还是旧版插件代码，直接删文件会让插件加载失败；
 *   4. 仓库里的多个测试文件。
 *
 * 所以：把真正的平台适配搬进 `secure-store.mjs`，本文件只做 re-export。
 * 这样「文件名仍叫 windows」不再等于「只能在 Windows 跑」，两个目标同时满足：
 * 老引用不断、新代码可移植。
 *
 * 迁移完成后（隐私库与公开仓都切到 secure-store.mjs）可以删掉本文件，
 * 但那需要一次版本发布，不在本次范围内。
 *
 * @module remote-access/windows
 * @deprecated 直接 import './secure-store.mjs'
 */

export {
  dataDirectory,
  loadSakuraToken,
  saveSakuraToken,
  backupEncrypted,
  tokenPath,
  credentialStoreInfo,
} from './secure-store.mjs';
