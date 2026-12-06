# DSH Pal 远程访问服务（网关）的 Linux 容器镜像
#
# 为什么要有这个镜像：Linux 上没有桌面端进程可以杀，NAS 上的 DSH 是**另一个容器**。
# 所以容器里的网关要能通过 Docker Engine API 把那个容器停掉再启动（见 docker-restart.mjs），
# 而不是在容器里 taskkill —— 那杀不到任何东西。
#
# 构建（在项目根的 tools/remote-access 下）：
#   docker build -t dsh-pal-gateway .
#
# 运行见 docs/LINUX.md 的「Docker 部署」一节。

FROM node:22-alpine

# 只用生产依赖：这个镜像里不需要测试与开发工具。
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY . .

# 网关监听的是回环地址（127.0.0.1），必须和 DSH 共享网络命名空间才连得上：
#   docker run --network container:deepseek-harness ...
# 数据目录挂卷，重启进度与配置才不会随容器重建丢失。
VOLUME ["/data"]

ENV NODE_ENV=production \
    PAL_DATA_DIR=/data \
    PAL_DOCKER_SOCKET=/var/run/docker.sock

CMD ["node", "run.mjs"]
