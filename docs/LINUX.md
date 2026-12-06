# 在 Linux 上跑 DSH Pal 的核心服务

> 这份文档解决一件事：**把 `tools/remote-access` 那套网关（含隧道、性能面板、配对）在
> 一台 Linux 机器上从零跑起来，并让它开机自启。**
>
> 不涉及 Android App 的编译；App 侧不需要任何改动，它连的就是同一个网关。
> 全流程只用普通用户权限（systemd **用户级**服务），不需要 root —— 除了可选的 `--lingering`。
>
> **动手前先看第 5 节的「已知限制」**，那里写清了哪些能力在 Linux 上确实还没有。

---

## 一、成功标志（先想清楚什么样算成功）

1. `systemctl --user status dsh-pal-remote-access --no-pager` 显示 `active (running)`；
2. 数据目录里 `gateway.log` 在持续增加，`state.json` 存在；
3. 手机 App 扫/点配对链接后能进工作区；
4. App 的「电脑状态」页能看到 CPU / 内存 / 磁盘（有 NVIDIA 卡时还有 GPU 卡片）。

四条都满足才算部署完成。任何一条不满足，按第 6 节排查。

---

## 二、前置条件

| 项 | 必需？ | 怎么验证 | 缺了会怎样 |
|---|---|---|---|
| Node.js **≥ 22** | 必需 | `node --version` | `package.json` 的 `engines` 就是 `>=22`；低版本语法/`node --test` 行为都不保证 |
| `npm` | 必需 | `npm --version` | 装不了 `qrcode` / `yaml` 两个依赖 |
| `age`（推荐）或 `openssl` | 可选 | `age --version` / `openssl version` | 都没有时访问密钥降级成 **0600 明文**存盘，脚本会如实标注「未加密」 |
| `nvidia-smi` | 可选 | `nvidia-smi --query-gpu=name --format=csv,noheader` | 没有就没有 GPU 卡片（见第 5 节第 1 条） |
| systemd ≥ 240 | 可选 | `systemctl --version` | 低于 240 时 unit 里的 `StandardOutput=append:` 不支持，按第 5 节第 4 条改 |

> frpc 客户端**不用你手装**：`install-client.mjs` 会按平台自动下官方的
> `linux_amd64` / `linux_arm64` 版本，校验大小 + MD5 后落到 `bin/` 并 `chmod 755`。

---

## 三、五步部署

### 第 1 步：装 Node.js 22 或更高

Debian / Ubuntu：

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
node --version
```

Fedora / RHEL：`sudo dnf install -y nodejs`（若版本低于 22，改用 nvm 或 NodeSource 源）。

**成功标志**：`node --version` 输出 `v22.x` 或更高（本项目在 Windows 上用的是 v24.22.1）。
**失败处理**：`node` 装完还是老版本 → 大概率 PATH 里先命中了系统自带的旧 node，
用 `which -a node` 确认，`sudo apt remove nodejs && sudo apt install -y nodejs` 重装。

### 第 2 步：装依赖

```bash
cd <项目目录>/tools/remote-access
npm install --omit=dev
```

**成功标志**：目录下出现 `node_modules/`，且 `node -e "console.log(require('node:fs').existsSync('node_modules/qrcode'))"` 输出 `true`。
**失败处理**：卡在下载 → `npm config set registry https://registry.npmmirror.com` 后重试。

### 第 3 步：写配置（三选一）

配置固定在数据目录的 `config.json`（见第 4 节）。**里面不允许出现 token / 密码**，
`validateConfig` 见到 `token`/`password`/`authtoken`/`secret` 会直接报错 —— 凭据走加密存储。

**A. 国内 frp（Sakura）全自动**

```bash
cd <项目目录>/tools/remote-access
# 3.1 存访问密钥（natfrp 管理面板 → 访问密钥），有 age/openssl 就真加密
node -e "import('./secure-store.mjs').then(m=>m.saveSakuraToken(process.argv[1]))" '<访问密钥>'
node -e "import('./secure-store.mjs').then(m=>console.log(m.credentialStoreInfo()))"   # 看当前是加密还是明文
# 3.2 选一个免费大陆节点（节点 ID 见 natfrp 隧道页的节点列表）
node setup-sakura.mjs <节点ID>
# 3.3 生成 config.json（注意：必须显式传 dsh 配置路径，原因见第 5 节第 3 条）
node configure.mjs "$HOME/.dsh/profiles/desktop/cordis.patch.yml"
```

**成功标志**：最后打印 `{"configured":true,...}`，数据目录里同时出现 `config.json`、
`sakura-provisioned.json`、`bin/frpc-<版本>`。

**B. 已有自己的 HTTPS 入口（`provider: external`）**

自己写 `config.json`（`publicOrigin` 必须是域名，不能是 IP 或 localhost，且要有受信证书）：

```json
{"version":1,"provider":"external","publicOrigin":"https://pal.example.com","gatewayPort":18772}
```

**C. 局域网 / IPv6 直连（可选附加）**

在 `config.json` 里加上（局域网走 http 直连，不需要证书）：

```json
"direct":{"enabled":true,"ipv6":true,"lan":true}
```

### 第 4 步：前台试跑 + 配对

```bash
cd <项目目录>/tools/remote-access
node run.mjs          # 前台跑，Ctrl+C 退出；这一步不要放进后台，先看见日志
```

另开一个终端验证：

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18772/   # 有 200/401 之类的状态码，不是 000
```

**成功标志**：上面有状态码；数据目录出现 `state.json`；`gateway.log` 有启动行。

配对（Linux 上没有二维码弹窗 —— 那个窗口是 PowerShell 写的）：

```bash
node show-pair.mjs --print-url
```

输出是一段 JSON，把里面的 `deepLink` 发到手机上点开即可（`url` 也可以粘到浏览器，
但 WebView 与系统浏览器的 Cookie 不共享，**点链接才是正路**）。

**失败处理**：`EADDRINUSE` → 改 `config.json` 的 `gatewayPort`（和 `dshPort` 不能相同）；
`publicOrigin must use the hostname covered by a trusted TLS certificate` → 换成域名。

### 第 5 步：开机自启（systemd 用户服务）

```bash
cd <项目目录>/tools/remote-access
node install-linux.mjs --print      # 只打印 unit 内容，一个字节都不写
node install-linux.mjs --install    # 写入 ~/.config/systemd/user/dsh-pal-remote-access.service
```

`--install` **不会**替你动系统状态，它只打印下面三条命令，**由你自己执行**（看得见、可回滚）：

```bash
systemctl --user daemon-reload
systemctl --user enable --now dsh-pal-remote-access.service
systemctl --user status dsh-pal-remote-access.service --no-pager
```

想让它在**你没登录时也自启**（掉线后能远程连）：`sudo loginctl enable-linger $USER`。

**成功标志**：`status` 是 `active (running)`；`tail -f <数据目录>/gateway.log` 有输出；重启机器后仍是 running。
**卸载**：`node install-linux.mjs --uninstall` 打印 `disable` + `rm` 命令，自己执行。

---

## 三·五、Docker 部署（NAS 上推荐这条，2026-12-06 新增并在真机验证）

如果 DSH 本身跑在容器里（NAS 常见形态），**不要**用 systemd，用容器塞进去更省事：
镜像里的网关通过 Docker Engine API 停/启 DSH 容器，而不是在容器里杀进程
（容器里看不见别的容器的进程，杀了也没用）。

### 文件

| 文件 | 作用 |
|---|---|
| `tools/remote-access/Dockerfile` | 网关镜像（`node:22-alpine` + 生产依赖） |
| `tools/remote-access/docker-compose.gateway.yml` | compose 模板，三条硬要求写在文件头注释里 |
| `tools/remote-access/docker-restart.mjs` | 容器模式的重启实现（走 unix socket，**不需要 docker CLI**） |

### 五个动作（保姆级）

1. **确认 DSH 容器名**。在 NAS 上执行 `sudo -n docker ps --format '{{.Names}}'`，
   记下那个跑 DSH 的（本项目里叫 `deepseek-harness`）。
2. **把代码放到 NAS**（任一目录，示例 `/path/to/dsh-pal/tools/remote-access`），
   至少需要 `tools/remote-access/` 整个目录。
3. **准备数据目录**：`mkdir -p /path/to/pal-gateway-data`。
   这里会放 `config.json`、配对凭据、`restart-progress.json` —— **必须挂卷**，
   否则容器重建后配对关系全丢。
4. **写 `config.json`**（字段与 systemd 方案完全一样，见第 3 步），
   注意 `gatewayPort` 是网关自己监听的端口（默认 18772）。
5. **起容器**：
   ```bash
   cd /path/to/dsh-pal/tools/remote-access
   sudo -n docker compose -f docker-compose.gateway.yml up -d --build
   sudo -n docker logs -f dsh-pal-gateway      # 看它有没有起来
   ```

成功标志：`docker ps` 里 `dsh-pal-gateway` 是 `Up (healthy)`；
`docker exec dsh-pal-gateway wget -qS -O /dev/null http://127.0.0.1:18772/pal-control/status 2>&1 | head -1`
返回任意 `HTTP/...` 行（401 也算 —— 那证明进程活着且鉴权在工作）。

### 为什么有三条不能改（改了这个功能就废）

| 要求 | 原因 |
|---|---|
| `network_mode: "container:deepseek-harness"` | 网关只监听 `127.0.0.1`（安全设计），不共享网络命名空间就永远连不上 DSH |
| 挂 `/var/run/docker.sock`（读写） | 「远程重启」只能用 Engine API 停/启 DSH 容器。**代价**：能写这个 socket ≈ root，所以这个网关容器要当可信组件对待 |
| `/data` 是真卷 | 配对凭据 / token / 重启进度都在里面 |

### 容器模式下「重启」怎么走

手机点「开始重启」→ 网关 `POST /containers/deepseek-harness/stop?t=10` → 等它停 →
`POST .../start` → 等容器回到 `Running` → 再用端口指纹确认 DSH 真的应答 → 发 `done`。
配置项：`PAL_RESTART_CONTAINER=<容器名>`；Docker socket 换位置用 `PAL_DOCKER_SOCKET`。

> 真机验证记录（2026-12-06，本机 NAS，x86_64，Docker Engine Community）：
> 用一个替身容器跑通了「认出 → 停 → 确认停了 → 启 → 确认 Running」全链，
> **没有**动 `deepseek-harness` 本体。

细节排错见 [远程重启.md](远程重启.md)。

---

## 四、数据放在哪（和 Windows 一一对应）

| 内容 | Linux | Windows |
|---|---|---|
| 配置 / 凭据 / 日志 / frpc | `$XDG_DATA_HOME/DSHPal/remote-access`，未设则为 `~/.local/share/DSHPal/remote-access` | `%LOCALAPPDATA%\DSHPal\remote-access` |
| systemd unit | `~/.config/systemd/user/`（`$XDG_CONFIG_HOME` 优先） | 计划任务 `DSH-Pal-Remote-Access` |

路径解析只有一份实现：`tools/remote-access/paths.mjs`（网关、插件面板、安装脚本共用）。

---

## 五、已知限制（如实说明，不是待办清单里的借口）

1. **GPU 只有 NVIDIA。** Linux 上 GPU 数据唯一来源是 `nvidia-smi`；AMD / Intel / 无独显时
   接口返回 `gpus: []`，App 里**直接不显示 GPU 卡片**（不报错、也不编造数字）。
2. **Windows 专属入口在 Linux 上不可用**：`save-sakura-token.cmd`、`show-pair.cmd`、
   `install-autostart.ps1`、`pair-window.ps1`（二维码窗口）、`configure-direct.mjs` 的
   netsh 防火墙检查。替代方式已写在第 3、4 步。
3. **`configure.mjs` 的默认 dsh 配置路径是 Windows 的**（`%USERPROFILE%`），Linux 上必须把
   绝对路径作为第二个参数传进去，否则报错。
4. **systemd < 240** 不支持 `StandardOutput=append:`：把 unit 里那两行删掉，
   改用 `journalctl --user -u dsh-pal-remote-access -f` 看日志。
5. **用户级 unit 拿不到 `network-online.target` 的排序**（系统目标不进用户实例）。
   开机网络晚就绪时，frpc 会自己重连，不影响最终可用。
6. **「重启 DSH」按钮**：容器里走 Docker 模式（已在真 Docker 上验证，见第三·五节）；
   非容器的裸 Linux 走 `restart-service.mjs` 的 POSIX 分支（读 `/proc` 找进程、发信号），
   后者**没有在真机裸 Linux 上实测过**，第一次用请盯着日志。
7. **本轮验证范围**：所有代码只做了 `node --check` 与单元测试，`install-linux.mjs` 的
   `--install` 没有在任何 Linux 机器上执行过（也不应该在开发机上试）。第一次部署请先跑
   `--print` 看 unit 内容，确认 `ExecStart` 里的 node 与脚本路径正确再 `--install`。

---

## 六、常见报错对照

| 现象 | 原因 | 怎么办 |
|---|---|---|
| `LOCALAPPDATA 未设置…` | 在 Linux 上跑到了只认 Windows 环境变量的老代码路径 | 确认用的是本仓库的 `paths.mjs`，别用旧的 `windows.mjs` 拼路径 |
| 服务 `active` 几秒后 `failed` | `config.json` 不存在或没通过 `validateConfig` | 先第 3 步，再用 `node run.mjs` 前台跑一次看真实报错 |
| `gateway.log` 没有新内容 | unit 里的日志路径目录不存在 | 重跑 `install-linux.mjs --install`（它会 `mkdir -p` 数据目录） |
| App 连上但没有电脑状态 | Linux 采样器需要读 `/proc`，容器/受限环境下读不到 | 确认 `/proc/diskstats` 可读；首次采样返回 `warming` 属正常 |
| 配对链接过期 | 配对 token 有时效 | 重新 `node show-pair.mjs --print-url` |
