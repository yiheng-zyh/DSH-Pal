import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {dataDirectory} from './secure-store.mjs';

/**
 * 下载并校验官方 Sakura frpc 客户端。
 *
 * 【2026-11-26 NAS 移植】
 * 原实现写死 `archs.windows_amd64` 与 `.exe` 后缀，在 Linux 上直接抛
 * `Automatic client installation currently supports Windows x64`。
 * 现在按平台选择官方的 arch key 与文件名后缀；校验逻辑（size + MD5 +
 * 只接受 nya.globalslb.net 的 /natfrp/client/frpc/ 路径）**完全不变**。
 *
 * 为什么保留 MD5 而不是改成 sha256 校验源：
 * 上游（natfrp）发布的元数据里就只有 MD5（`entry.hash`）。
 * 它的用途是"防下载损坏"，**不是签名** —— 这一点在返回值里另有 sha256
 * 供本地锁定（config.frpcSha256），别把两者混为一谈。
 */

/**
 * 当前平台对应的官方客户端 arch key 与可执行文件后缀。
 *
 * 官方 `/v4/system/clients` 的 `frpc.archs` 里可用的键（按 natfrp 文档）：
 *   windows_amd64 / linux_amd64 / linux_arm64 / darwin_arm64 …
 *
 * @returns {{archKey:string, suffix:string}}
 */
export function clientTarget() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
  if (process.platform === 'win32') {
    if (process.arch !== 'x64') throw Error('Windows client installation supports x64 only');
    return {archKey: 'windows_amd64', suffix: '.exe'};
  }
  if (process.platform === 'linux') return {archKey: `linux_${arch}`, suffix: ''};
  if (process.platform === 'darwin') return {archKey: `darwin_${arch}`, suffix: ''};
  throw Error(`No official frpc client for platform ${process.platform}/${process.arch}`);
}

export async function installClient(){
  const target = clientTarget();
  const r=await fetch('https://api.natfrp.com/v4/system/clients',{signal:AbortSignal.timeout(20000),redirect:'error'});
  if(!r.ok)throw Error('Could not read official client metadata');
  const metadata=(await r.json()).frpc;
  if(!/^[0-9a-z.-]+$/i.test(metadata?.ver))throw Error('Invalid official version metadata');
  const entry=metadata.archs?.[target.archKey];
  if(entry===undefined)throw Error(`Official metadata has no ${target.archKey} build`);
  const url=new URL(entry?.url);
  if(url.protocol!=='https:'||url.hostname!=='nya.globalslb.net'||!url.pathname.startsWith('/natfrp/client/frpc/')||
    !Number.isSafeInteger(entry.size)||entry.size<1000000||entry.size>100000000||!/^[a-f0-9]{32}$/i.test(entry.hash))
    throw Error(`Unexpected official ${target.archKey} client metadata`);

  const directory=path.join(dataDirectory(),'bin');await fs.mkdir(directory,{recursive:true});
  const file=path.join(directory,`frpc-${metadata.ver}${target.suffix}`);
  let bytes;try{bytes=await fs.readFile(file);}catch(e){if(e.code!=='ENOENT')throw e;}
  let fresh=false;
  if(!bytes){
    const response=await fetch(url,{signal:AbortSignal.timeout(90000),redirect:'error'});
    if(!response.ok)throw Error('Official client download failed');
    const chunks=[];let size=0;
    for await(const chunk of response.body){size+=chunk.length;if(size>entry.size)throw Error('Client exceeds declared size');chunks.push(chunk);}
    bytes=Buffer.concat(chunks);fresh=true;
  }
  // Upstream publishes MD5 for accidental corruption; it is not a signature.
  if(bytes.length!==entry.size||createHash('md5').update(bytes).digest('hex')!==entry.hash.toLowerCase())
    throw Error('Client download differs from upstream size/checksum; existing file was not overwritten');
  const sha256=createHash('sha256').update(bytes).digest('hex');
  if(fresh){
    await fs.writeFile(file,bytes,{flag:'wx'});
    // POSIX 上必须可执行，否则 spawn 会 EACCES。
    if(process.platform!=='win32')await fs.chmod(file,0o755);
  }
  return {path:file,sha256,version:metadata.ver,platform:target.archKey};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))
  console.log(JSON.stringify(await installClient()));
