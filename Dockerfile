# POLYGLOBE 3D · 情报图层（独立版）
# 构建：前端 Vite 产物 + Bun 服务端，单进程、单端口
FROM oven/bun:1 AS build
WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build

FROM oven/bun:1-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json bun.lock* ./
RUN bun install --production --frozen-lockfile
COPY --from=build /app/client/dist ./client/dist
COPY server ./server
COPY drizzle ./drizzle
COPY .env.example ./
# 数据卷：SQLite 数据库文件
VOLUME ["/app/data"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD bun -e "const p = process.env.PORT || 3000; const r = await fetch('http://127.0.0.1:' + p + '/api/health'); process.exit(r.ok ? 0 : 1)"
CMD ["bun", "server/src/index.ts"]
