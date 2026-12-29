FROM oven/bun:1.4.3

WORKDIR /app

# ACT: 系统依赖与业务代码无关，放在 COPY 之前；改代码重建时可直接命中缓存，避免重装 Chromium。
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates ffmpeg chromium \
    && rm -rf /var/lib/apt/lists/*

COPY . .

# ACT: 保留工作区与依赖以兼容运行时动态加载；需要缩减镜像时再拆分构建阶段。
RUN bun install --frozen-lockfile

RUN bun run build:server \
    && mkdir -p data/workspaces/myProject \
    && chown -R bun:bun data

ENV NODE_ENV=production
ENV TOONFLOW_DATA_DIR=/app/data

USER bun
EXPOSE 3000

CMD ["bun", "build/server/index.js"]
