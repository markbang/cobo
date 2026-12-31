# Cobo

[English](./README.md)

Cobo 为每位用户提供一个个人助理。M0 工作台围绕同一段对话组织流式回复、决策卡片、通知、定期任务（Loops）和可编辑的记忆。浏览器只访问 Cobo 同源的 `/api/*`，由服务端对接 Cohub。

**当前状态：** M0 可在本地演示。真实 Logto 与 Cohub 联调、平台 Mod 上线和生产发布均未完成。

## 无需凭据的本地演示

使用 Bun ≥ 1.5.0 和 Node.js 24，在仓库根目录执行命令。CLI 测试还需要带 `sh`、`bash` 和 `flock` 的 Unix 环境。

```sh
bun install --frozen-lockfile
COBO_AUTH_MODE=dev bun run dev
```

打开 <http://127.0.0.1:5173> 并登录。Vite 将 `/api` 转发到 `127.0.0.1:3000`。发送「帮我安排工作日晨报」，观察流式回复，选择 **08:00** 或 **09:00**。再编辑一条记忆，刷新页面确认修改仍在。

晨报回复来自预设脚本，选择时间不会真的定时发送。演示使用本地身份、内存 SQLite 和仅在当前进程内有效的 `FakeCohubAdapter`。请勿设置 `COBO_DB_PATH`；重启 API 后两处数据都会重置。演示不会调用真实模型、执行定时任务或投递钩子事件。开发登录仅限开发或测试环境的本机回环地址。

## 验收

```sh
bun test
bun run lint
bun run typecheck
bun run check-server-boundary
bun run check-contrast
bun run build
bun audit --prod
bunx playwright install --with-deps chromium
bun run e2e
```

Playwright 会在 `127.0.0.1:4173` 启动构建产物，失败不重试。请保持该端口空闲。如需在构建后手动预览单进程版本，使用下列命令，不要使用会强制进入生产模式的 `bun run start`：

```sh
NODE_ENV=test COBO_AUTH_MODE=dev COBO_DB_PATH=:memory: \
  COBO_ORIGIN=http://127.0.0.1:4173 PORT=4173 bun server.ts
```

## 真实环境配置

### Logto 与平台 Mod

将 `COBO_ORIGIN` 设为浏览器和沙箱均可访问、不带路径的 HTTPS 源地址。在 `https://auth.neta.art/` 的 Logto 传统 Web 应用中注册回调地址 `${COBO_ORIGIN}/api/auth/callback`。Cobo 请求 `openid offline_access profile email` 权限范围和 `https://api.talesofai` 资源，访问令牌需包含 `talesofai_uuid`。

将示例中的地址替换为同一 `COBO_ORIGIN`。构建会固定该地址，地址更改后需重新打包。每次都用新的空暂存目录：

```sh
stage=$(mktemp -d)
COBO_ORIGIN=https://cobo.example.org bun packages/cobo-cli/build-mod.ts "$stage"
```

将 `$stage` **目录内的全部内容**复制到可挂载的 Cohub Mod Space 根目录，包括 `.cohub/setup.sh`，保留可执行权限。将该 Space 的 ID 填入服务端的 `COBO_PLATFORM_MOD_SPACE_ID`。沙箱需提供 Node.js 24、`sh`、`flock` 和 `sha256sum`。

### 单进程服务

服务端使用 `COBO_AUTH_MODE=logto`（默认）。仅在服务端注入 `LOGTO_APP_ID`、`LOGTO_APP_SECRET`、稳定的随机值 `LOGTO_COOKIE_SECRET`（至少 32 个字符）和与平台匹配的 `COHUB_EXECUTION_SIGNING_KEY`。可选的 `COHUB_BASE_URL` 用于覆盖 SDK 服务地址。

平台为 CLI 和钩子注入短期 `COHUB_EXECUTION_TOKEN`，用于回调 `POST /api/internal/agent/*`。不要把密钥打包进 Mod。

将 `COBO_DB_PATH` 指向已有、可写、持久化的本地目录中的文件（默认文件名 `cobo.sqlite`）。依次运行 `bun run build` 和 `bun run start`。单个 Bun 进程在 `0.0.0.0:$PORT`（默认 `3000`）提供 API、服务端渲染和静态资源。由反向代理终止 HTTPS，并为 `/api/events`（SSE）关闭缓冲。

首次使用时，检查初始化流程是否将 Mod 挂载到 `/mods/cobo`、回读 `.cohub/hooks/` 下的对话结束和文件变更钩子，并执行 `/mods/cobo/bin/cobo probe`。确认 `.cohub/cobo/probe.json` 已更新，包含 `ok: true`、匹配的源地址和新的 `checkedAt`。探针只验证安装，仍需单独验证真实回调是否送达。

## 数据分工与仓库结构

- **SQLite**（Drizzle + `bun:sqlite`）在启动时自动迁移。持久化整个目录，包含 WAL 相关文件。库中保存经 AES-GCM 加密的 Logto 会话、用户、助理绑定、消息、决策、通知、定期任务、交付物引用和回调去重记录。浏览器只通过 HttpOnly Cookie 持有会话 ID。
- **SpaceFS** 保存 `AGENTS.md`、`memory/`、`goals/` 和 `deliverables/` 的实际内容。服务端检查文件版本并在冲突时重试；沙箱 CLI 使用 `flock` 加锁并原子替换文件。

| 路径 | 职责 |
| --- | --- |
| `apps/web` · `packages/ui` | TanStack Start / React 工作台与共享 StyleX 组件 |
| `packages/protocol` · `packages/sdk` | Zod 协议、类型化 API 客户端和 SSE 事件接收 |
| `packages/server` · `server.ts` | Hono 路由、认证、存储、Cohub 适配器与 Bun 入口 |
| `packages/cobo-cli` | 沙箱 CLI、Mod 打包与钩子回调 |
