# Cobo

[English](./README.md)

Cobo 为每位用户提供一个个人助理。M0 工作台围绕同一段对话组织流式回复、决策卡片、通知、定期任务（Loops）和可编辑的记忆。浏览器只访问 Cobo 同源的 `/api/*`，由服务端对接 Cohub。

**当前状态：** M1 新增可恢复的工作区初始化、Mod 打包、钩子投递验证、签名回调和独立的记忆整理流程。仅做了本地验证，未接入真实 Logto、Cohub、令牌签发端或模型。M0 仍可无凭据演示。平台 Mod 和生产服务均未上线。

## 无需凭据的本地演示

使用 Bun ≥ 1.5.0 和 Node.js 24，在仓库根目录执行命令。集成测试还需要带 `sh`、`bash`、`flock`、`cmp` 和 `sha256sum` 的 Unix 环境。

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

单独复验 M1：`bun test packages/server/src/provision/mod-integration.test.ts packages/server/src/memory-pass.test.ts`。前者在临时工作区和只读 Mod 目录中运行实际打包的安装脚本、命令探针和生成的文件钩子，本地模拟 SDK 传输和事件来源。后者使用测试签名回调和本机回环 SDK 端点，不需要真实凭据。

## 真实环境配置

### Logto 与平台 Mod

将 `COBO_ORIGIN` 设为浏览器和沙箱均可访问、不带路径的 HTTPS 源地址。在 `https://auth.neta.art/` 的 Logto 传统 Web 应用中注册回调地址 `${COBO_ORIGIN}/api/auth/callback`。Cobo 请求 `openid offline_access profile email` 权限范围和 `https://api.talesofai` 资源，访问令牌需包含 `talesofai_uuid`。

将示例中的地址替换为同一 `COBO_ORIGIN`。构建会固定该地址，地址更改后需重新打包。每次都用新的空暂存目录：

```sh
stage=$(mktemp -d)
COBO_ORIGIN=https://cobo.example.org bun packages/cobo-cli/build-mod.ts "$stage"
```

将 `$stage` **目录内的全部内容**复制到可挂载的 Cohub Mod Space 根目录，包括 `.cohub/setup.sh`、`AGENTS.md` 和 `.agents/skills/`，保留可执行权限。将该 Space 的 ID 填入服务端的 `COBO_PLATFORM_MOD_SPACE_ID`。先部署配套 Mod，再部署服务端。沙箱需提供只读的 `/mods/cobo`、可写的 `/workspace`、Node.js 24、`sh`、`flock`、`cmp` 和 `sha256sum`，并启用命令执行、文件事件和钩子执行。服务端需有列出定时任务的权限，即使任务列表为空。

安装脚本不下载依赖，在 `.cohub/cobo/` 下安装 `bin/cobo`、`lib/cobo.mjs`、`package.json`、托管指令和 `cobo-memory`、`cobo-delivery` 两项技能。同目录的 `install.json` 记录文件摘要。重复运行会更新未被手改的托管副本，遇到手改冲突则停止，不替换用户根目录的指令或技能。钩子调用挂载目录里的可执行文件。

### 单进程服务

服务端使用 `COBO_AUTH_MODE=logto`（默认）。仅在服务端注入 `LOGTO_APP_ID`、`LOGTO_APP_SECRET`、稳定的随机值 `LOGTO_COOKIE_SECRET`（至少 32 个字符）和与平台匹配的 `COHUB_EXECUTION_SIGNING_KEY`。可选的 `COHUB_BASE_URL` 用于覆盖 SDK 服务地址。

平台需为 `POST /api/internal/agent/*` 回调注入短期 `COHUB_EXECUTION_TOKEN`，切勿把签名密钥或长期凭据写入 Mod 或工作区。上线前需与签发端核对[本地授权策略](./packages/server/src/auth/execution.md)：假设采用 HS256 JWT、Unix 秒级时间、匹配的用户和工作区，来源为 `turn` 或 `hook`，至少有 `space.view` 和 `file.view`。除基础文件同步外，还需 `session.view` 和 `session.prompt.fullaccess`。对话回调必须绑定主会话和轮次；轮次结束钩子要么同时绑定两者，要么都不绑定。工作区级钩子令牌不对单个事件签名。401 先查签名、时间和归属，403 先查来源、权限和绑定。

将 `COBO_DB_PATH` 指向已有、可写、持久化的本地目录中的文件（默认文件名 `cobo.sqlite`）。依次运行 `bun run build` 和 `bun run start`。单个 Bun 进程在 `0.0.0.0:$PORT`（默认 `3000`）提供 API、服务端渲染和静态资源。由反向代理终止 HTTPS，并为 `/api/events`（SSE）关闭缓冲。

将反向代理对 `GET /api/workbench` 的上游读取超时设为大于该路由在 Bun 中的 180 秒空闲超时（例如 200 秒）。首次打开工作台时，服务端可能要等安装、命令探针和钩子投递完成后才开始响应。

### 就绪条件与恢复

首次经登录验证的工作区请求会初始化新助理，或升级 M0、M1 绑定（安装版本 1、2）。流程复用已保存的工作区及会话 ID，检查主会话和记忆会话是否独立，更新托管的 CLI 和技能，核对工作区和挂载目录里的 CLI 是否一致。只补齐缺少的 `AGENTS.md`、`memory/entries.json`、`goals/` 和 `deliverables/`，不替换已有用户内容。

1. 服务端写入并回读 `.cohub/hooks/00-turn-settled.yml` 和 `10-fs-sync.yml`，在沙箱核对文件原文后执行 `/mods/cobo/bin/cobo probe`。新生成的 `.cohub/cobo/probe.json` 需报告成功且源地址匹配。
2. 服务端将新的随机值（nonce）写入保留路径 `goals/cobo-probe.json`，最多等待 15 秒回读 `.cohub/cobo/hook-probe.json`。只有基础 `fs-sync` 事件会记录 nonce、事件 ID、钩子路径、源地址、时间戳和两份 YAML 的 SHA-256。纯探针事件不发起 HTTP 回调。该检查证明文件事件送达，不代表真实回调已获授权。
3. `cronJobs.list` 必须能逐一匹配库中定时任务的 ID、会话、表达式、时区和启用状态，包括已暂停的任务。初始化不会创建测试定时任务。

全部通过后 SQLite 才写入 `ready` 和 `SETUP_VERSION = 3`。安装清单和探针的**格式版本**仍为 1。当前版本已就绪的绑定会跳过安装，重启后也一样。回调不能发起初始化或升级。遇到失败时检查挂载内容、固定源地址、托管文件手改冲突、钩子事件和定时任务绑定。解决冲突前先保存个人修改。重新打开工作台即可沿用已保存的绑定、发起新挑战重试，不要伪造回执或手动标记就绪。

### 记忆整理

主会话完成一轮对话后，服务端读取原始对话，去重后向记忆会话提交整理请求。记忆会话自己的结束事件不会递归触发。`compactFirst` 依据记忆会话最近一次符合条件的轮次完成时间和对应服务商、模型的提示缓存 TTL（秒）判断是否先压缩。`cacheTtl: "1h"` 取 `long`，其余取 `short`。TTL 缺失、无效或不可用时，改用 `COBO_MEMORY_IDLE_MINUTES`，默认 `45`，须为非负数，设为 `0` 表示符合条件就立即压缩。无可靠完成时间或仍在运行时不压缩。读取历史失败或提交被拒后，重新投递会复用同一消息 ID。

## 数据分工与仓库结构

- **SQLite**（Drizzle + `bun:sqlite`）在启动时自动迁移。持久化整个目录，包含 WAL 相关文件。库中保存经 AES-GCM 加密的 Logto 会话、用户、助理绑定、消息、决策、通知、定期任务、交付物引用和回调去重记录。浏览器只通过 HttpOnly Cookie 持有会话 ID。
- **SpaceFS** 保存 `AGENTS.md`、`memory/`、`goals/` 和 `deliverables/` 的实际内容。服务端检查文件版本并在冲突时重试；沙箱 CLI 使用 `flock` 加锁并原子替换文件。

| 路径 | 职责 |
| --- | --- |
| `apps/web` · `packages/ui` | TanStack Start / React 工作台与共享 StyleX 组件 |
| `packages/protocol` · `packages/sdk` | Zod 协议、类型化 API 客户端和 SSE 事件接收 |
| `packages/server` · `server.ts` | Hono 路由、认证、存储、Cohub 适配器与 Bun 入口 |
| `packages/cobo-cli` | 沙箱 CLI、Mod 打包与钩子回调 |
