# Cobo

[English](./README.md)

Cobo 是你的个人团队。可以先找 **CoS**，也可以直接与其他成员对话。每位成员都有独立的对话、交付物和盯办，全队的待拍板事项和提醒汇集在「动态」里。

- **CoS · 幕僚长**：整理简报、排优先级、权衡方案，委派工作后提炼结论。详细产品规格、里程碑拆解和迭代跟踪交给 PM，最终决定留给你。
- **PM · 产品与项目经理**：精简需求、定范围、写验收标准、跟进项目风险。不代管私人日程，也不裁定跨项目的优先级，这些事请找 CoS 统筹。

**部署模式。** 执行真实任务、交付文件请用 [Agent 任务](#agent-任务)。[直聊模式](#直聊模式)仅作只读回滚选项。离线演示使用预设规则。委派、盯办等需要完整集成和兼容的签发端与平台 Mod。本地测试不验证线上凭据或交付。

## 无需凭据的本地演示

使用 Bun ≥ 1.5.0 和 Node.js 24，在仓库根目录执行命令。集成测试还需要带 `sh`、`bash`、`flock`、`cmp` 和 `sha256sum` 的 Unix 环境。

```sh
bun install --frozen-lockfile
COBO_AUTH_MODE=dev bun run dev
```

打开 <http://127.0.0.1:5173> 并登录。Vite 将 `/api` 转发到 `127.0.0.1:3000`。在「设置 → 语言」切换简体中文或英文。

### 体验一次协作

1. 给 CoS 发送「产品规划：为团队做一个轻量反馈箱，拆里程碑并写验收标准」。PM 在后台接手，两边对话都能展开 **CoS → PM** 协作卡。等状态变成「已回报」，看 CoS 提炼的建议：先做站内结果，若提交人找不到结果、需要追问，再考虑邮件。
2. 展开回报或点「查看 PM 的对话」。PM 实际写入并登记三份文件：`反馈箱产品规格.md`、`验收清单.csv` 和 `里程碑.html`。可以预览、下载，检查断网重试和多人同时认领时如何验收。
3. 切回 CoS，点「待拍板」（有待决事项时「动态」的入口）。在全队收件箱里回答 PM 提出的一个问题：**首版要发结案邮件吗？** 和直接点原卡片一样，答复会回到 PM 对话。切到 PM，刷新检查结果。
4. 给 PM 发送「每周五复盘反馈箱进度和风险」。默认时间为 **每周五 16:00（上海时间，`Asia/Shanghai`）**，可以改时间，或改为每周一、工作日、每天。**只有在原跟进卡上确认，才会创建归属 PM 的定时盯办。** 在「盯办」中立即试跑或暂停。演示统计 PM 名下各项目的登记文件和待拍板事项，不含时间安排确认卡，不能据此认定项目进度或验收通过。

也可以直接给 PM 分别发送「写一份反馈箱 PRD」「帮我定反馈箱首版范围，哪些可以先不做？」「对比反馈箱里程碑」，试试生成规格、多选和方案对比。

### 切换和自定义成员

- 桌面端从侧栏选成员，手机端点当前成员名旁的箭头。「交付物」和「盯办」默认显示当前成员，可切到「全部」。「动态」始终显示全队事项，并标明归属。
- 编辑当前成员，或点「新建成员」。选头像，填写名称、固定标识（如 `editor`）、一句话角色、工作指令和反职责。比如让编辑精简文稿，但不对外发布。标识在团队内唯一，创建后不可改；限 2–32 位小写字母、数字和短横线，以字母开头，不能以短横线结尾。
- 在「记忆」里选择「共享」或当前成员「专属」，添加、编辑或忘记一条记忆。试着把常用时区存为共享，把验收清单格式存为 PM 专属，再切到 CoS 对照。

### 更多示例

- **CoS**：发送「帮我安排工作日晨报」，选择 **08:00** 或 **09:00**。再分别发送「方案对比」「多选」「确认简报」，试着选方案、勾选多个栏目、修改时间和频率后确认。刷新页面检查结果。这些晨报卡片只发送答复，不建定时任务。
- **盯办 → 新建盯办**：为当前成员按浏览器时区设置定时任务，或选择文件变更（记忆、交付物）、外部 Webhook。**立即试跑**只执行一次，不改原计划。暂停后不可触发或试跑。运行完成且摘要非空、有变化时，动态里才会收到静默通知，同一盯办的未读更新合并显示。
- **交付物**：给 CoS 分别建记忆和交付物变更盯办。向 CoS 发送「交付物」，可预览并下载 Markdown、JSON、WebP 和静态 HTML。这批文件只触发 CoS 已启用的交付物盯办，每项一次。编辑共享或 CoS 专属记忆可验证记忆盯办。

开发登录仅限开发或测试环境的本机回环地址。开发模式每分钟检查一次本地定时计划，测试模式不会自动走时。产品内的文件变更和签名请求在本地模拟钩子投递，不调用平台定时任务或外部钩子服务。

不设 `COBO_DB_PATH` 时，重启 API 会重置内存数据库。开发模式即使使用磁盘数据库，重新登录也只能恢复业务记录、会话绑定和定时计划，**不能恢复** `FakeCohubAdapter` 进程内的文件和轮次。重启后记忆内容和交付物原件会丢失，库中可能仍有文件引用。

## 验收

```sh
bun test
bun run lint
bun run typecheck
bun run check-server-boundary
bun run check-contrast
bun run build
bun run check-server-boundary --built
bun audit --prod
bunx playwright install --with-deps chromium
CI=true bun run e2e --retries=0
```

构建已包含 `--built` 检查，上面的独立命令可复查浏览器产物。Playwright 会在 `127.0.0.1:4173` 启动构建产物，失败不重试。请保持该端口空闲。如需手动单端口预览，构建后执行下列命令并打开 <http://127.0.0.1:4173>。不要使用会强制进入生产模式的 `bun run start` 进行开发登录。

```sh
NODE_ENV=test COBO_AUTH_MODE=dev COBO_DB_PATH=:memory: \
  COBO_ORIGIN=http://127.0.0.1:4173 PORT=4173 bun packages/server/src/server.ts
```

单独复验 M1：`bun test packages/server/src/provision/mod-integration.test.ts packages/server/src/memory-pass.test.ts`。前者在临时工作区和只读 Mod 目录中运行实际打包的安装脚本、命令探针和生成的文件钩子，本地模拟 SDK 传输和事件来源。后者使用测试签名回调和本机回环 SDK 端点，不需要真实凭据。

单独复验 M2：在 Bash 中运行 `bun test packages/server/src/{cards,artifacts,loop-runs,webhooks,db/loop-upgrade}.test.ts`。完整浏览器测试用同一个离线用户依次验证文件预览、决策和盯办。签名中继测试使用本机回环 SDK 端点，不能据此判定真实签发端或钩子已经可用。

单独复验 M3：在 Bash 中运行 `bun test packages/server/src/{db/team-upgrade,team,handoffs,provision/scoped-hooks}.test.ts packages/cobo-cli/src/index.test.ts`，检查升级与重开、成员路由、签名交接、文件盯办和 CLI。不代表真实环境回调已经送达。

## Agent 任务

沿用[直聊模式](#直聊模式)的 Logto 登记、构建和仅服务端持有的密钥。设置 `COBO_INTEGRATION=agent`，`COHUB_SPACE_ID` 必须为真实服务宿主工作区 ID（禁止在此执行），`COBO_PLATFORM_MOD_SPACE_ID` 指向另一个工作区，其中已将 `packages/cobo-cli/platform-mod/` 发布为 Save。不能使用完整模式的回调 CLI 包。为目标用户授权读取 Mod 及其最新 Save。用户在自己的专属工作区需要创建和查看会话、完整执行和只读提问、读写文件、管理挂载、执行命令和查看任务状态的权限。沙箱需提供 Node.js 26 和 `flock`。不要转发宿主凭据。

**从直聊或 Agent v1 升级。** 等任务完成，停止单进程，对 SQLite 做包含 WAL 状态的一致性备份。保留原域名、Logto 应用、Cookie 密钥及 `COBO_DB_PATH`（默认 `cobo-direct.sqlite`），不要使用完整模式数据库。先发布向后兼容的 Mod Save，包含隐藏目录、`tools/cobo.ts`、`tools/memory-state.ts` 和 v1 交付规则，再升级服务端。服务会检查 `cobo-delivery-v2`、本地工具和 `cobo-memory-v1` 技能。迁移 `0003` 新增可为空的请求摘要列，用于文件复核，不额外保存请求原文。

登录后首次打开工作台或发起常规请求时，原工作区、成员主会话、角色资料、决策及历史不变。只补齐缺失的绑定（包括每位成员独立的 **Cobo Memory** 会话）和记忆文件。中断后重新打开工作台即可继续。单独复核历史文件不会触发初始化。

**回滚：** `direct` 仅供手动切换到只读直聊，不提供工具、文件访问或记忆，系统不会自动降级。若已迁移的数据库中已有记忆会话 ID，退回 `d141164` 时请按[离线回滚指南](./packages/server/scripts/memory-rollback.md)操作。每次切换前先停止接收请求，等对话和后台任务结束，停掉所有实例并备份**当前数据库**。启动旧程序前执行 `detach`，再升级到 v2 前在同一份库上执行 `restore`。切勿用发布前的备份覆盖当前库，否则会丢失新消息。

首次发送或确认卡片时，需明确允许所有成员在你的专属工作区执行命令、读写文件。浏览器按账号记住选择，可在设置中撤销。每次提交都校验同源和当前账号。仅登录不会安装扩展。首次授权执行时，先检查是否有任务在途，再将共享只读扩展挂到 `/mods/cobo`，工作区会短暂重启。挂载冲突不会覆盖；受阻时请等任务结束、确认来源权限和已发布的 Save 后重试。此后每次任务都会核对挂载、系统指令、成员指南和交付技能文件，新成员同样适用。

问 PM「反馈箱首版哪些功能可以先不做？」，就会直接在对话里看到回答。答疑、澄清、排优先级、只读检查和决策都不需要文件。需要下载时可以说「把验收清单保存成 CSV 文件」。两种请求都用原生 Agent（`mode: agent`，`accessMode: full_access`），不降级为直聊。只流式展示回复文字，不转发工具输出或思考过程。请求包含当前角色、任务和本次随机输出目录，不指定文件名或默认格式。

需要独立文件时，Agent 在本次目录下直接写入并回读一个文件。文件名由 1–80 个汉字、英文字母、数字、短横或下划线组成，再加 `.md`、`.csv`、`.html`、`.json` 或 `.txt`。服务端核对执行完成状态、工具调用、会话写入记录、轮次 ID 和序号，回读确认是非空且不超过 2 MiB 的 UTF-8 文件，才显示文件卡。预览、下载时重验哈希，HTML 仅在沙箱中静态预览。文件交付失败可原地重新核验，不重跑任务，兼容旧版带日期的 Markdown 文件。重启后，Cobo 会清除未完成的 Agent 回复草稿并标记失败；已绑定的轮次仍可复核文件。不开放回调、派活、Webhook 或盯办。`bun test packages/server/src/agent.test.ts` 使用本地 HTTP 夹具，不调用真实 Agent。

### Agent 记忆

- 打开「记忆」，选择共享或当前成员专属，即可添加、编辑或忘记。也可以直接说「请记住，我喜欢结论在前、理由在后。」成员用[本地工具](./packages/cobo-cli/platform-mod/.agents/skills/cobo-memory/SKILL.md)（`node /mods/cobo/tools/cobo.ts memory`，标准输入为 JSON）加锁、原子替换并回读验证。`log` 记录已完成工作，`check` 核验交付文件。工具不依赖回调，不携带凭据。
- 面板和工具使用同一份文件：团队共享 `memory/cobo.json`，成员专属 `bots/<slug>/memory/cobo.json`。专属按角色划分，不是操作系统级隔离。服务端按版本写入、回读并推送更新。每次主会话只带入共享和本成员最近的记忆作为参考，每个范围最多 8 条、2,048 字符，不带日志和遗忘摘要。记忆文件不算交付物。
- 不用先说「记住」。普通对话里明确说出的长期事实、好恶、做事规则和长期决定，成员可静默记在自己的专属记忆里。比如「我每周五都在杭州办公，下周会议怎么安排？」可留下前半句。问题、临时要求和猜测不算偏好，只有明确要求团队共享才写入共享记忆。
- 成功回复后，独立的只读原生 Agent（`read_only`）核对当轮用户原话与本成员最近的专属记忆，不从回答里提取事实，也不依赖前台先调用工具。服务端逐字核验，最多采纳 3 条；已写入的不重复添加。只有用户明确更改长期规则、同一主题唯一的旧条目已展示且原文和版本仍一致时，才可替换该专属条目。后台不能删除或修改共享条目，调用工具的结果不予采纳。筛选后没有证据时跳过模型调用，仍刷新记忆并记录已核验的文件交付；后台失败不影响已完成的回答。
- 记忆文件损坏或超出大小限制时，只有对应范围暂不可用。工作台、对话和其他记忆仍可使用。Cobo 不再带入该范围的旧记忆，保留原文件并拒绝对该范围的写入（HTTP 503）。修复文件或恢复有效副本后，重新打开工作台即可。
- 请勿提供秘密信息。系统拒绝匹配凭据、银行卡号等特征的文本。忘记后移除条目，只保留规范化文本的哈希，阻止相同文本被自动写回。**不会**清除历史对话、旧请求或备份。

## 直聊模式

显式设置 `COBO_INTEGRATION=direct`，仅支持 Logto。使用 `https://auth.neta.art/` 上获准访问 Cohub 的传统 Web 应用，精确注册回调地址 `${COBO_ORIGIN}/api/auth/callback`。能登录不等于能对话：用户需要带 `talesofai_uuid` 的 `https://api.talesofai` 资源访问令牌，以及创建和查看私有工作区与会话、发送只读对话和使用模型的权限。

用 Bun ≥ 1.5 在无凭据环境下执行 `bun install --frozen-lockfile` 和 `bun run build`。仅向服务进程注入 `LOGTO_APP_ID`、`LOGTO_APP_SECRET` 和稳定的随机值 `LOGTO_COOKIE_SECRET`（至少 32 个字符）。在已有可写目录中使用独立持久化 SQLite 文件（默认 `cobo-direct.sqlite`），不要复用完整模式的数据库，也不要转发宿主执行令牌。例如：

```sh
COBO_INTEGRATION=direct COBO_AUTH_MODE=logto COBO_ORIGIN=https://cobo.example.org \
  COBO_DB_PATH=/var/lib/cobo/direct.sqlite PORT=3000 bun run start
```

单进程运行，在 HTTPS 代理上为 `/api/events` 关闭缓冲。登录后可直接请 PM 列发布验收清单，再切到 CoS 排今天的优先级。每个账号独享一个 Cobo 工作区，每位成员独享一个会话。服务端将当前角色作为系统提示，按 `mode: "chat"`、`accessMode: "read_only"` 提交。回复流式显示，决策卡也会出现在「动态」。不提供工具执行、文件交付、记忆整理、成员间派活、自动盯办或 Webhook。即使配置签名密钥，主动回调与自动化入口也返回 404。不需要也不应配置平台 Mod 和执行签名密钥。

`COBO_INTEGRATION=direct COBO_AUTH_MODE=dev` 和未知模式均拒绝启动。省略 `COBO_INTEGRATION` 时默认 `full`，**不会**自动降级到直聊。运行 `bun test packages/server/src/direct.test.ts` 可在本地检查 SDK 收发和用户隔离。

## M4 完整模式实网接入准备

### Logto 与平台 Mod

将 `COBO_ORIGIN` 设为浏览器和沙箱均可访问、不带路径的 HTTPS 源地址。在 `https://auth.neta.art/` 的 Logto 传统 Web 应用中注册回调地址 `${COBO_ORIGIN}/api/auth/callback`。Cobo 请求 `openid offline_access profile email` 权限范围和 `https://api.talesofai` 资源，访问令牌需包含 `talesofai_uuid`。

将示例中的地址替换为同一 `COBO_ORIGIN`。构建会固定该地址，地址更改后需重新打包。每次都用新的空暂存目录：

```sh
stage=$(mktemp -d)
COBO_ORIGIN=https://cobo.example.org bun packages/cobo-cli/build-mod.ts "$stage"
```

将 `$stage` **目录内的全部内容**复制到可挂载的 Cohub Mod Space 根目录，包括 `.cohub/setup.sh`、`AGENTS.md` 和 `.agents/skills/`，保留可执行权限。将该 Space 的 ID 填入服务端的 `COBO_PLATFORM_MOD_SPACE_ID`。先部署配套 Mod，再部署服务端。沙箱需提供只读的 `/mods/cobo`、可写的 `/workspace`、Node.js 24、`sh`、`flock`、`cmp` 和 `sha256sum`，并启用命令执行、文件事件和钩子执行。服务端需有列出定时任务的权限，即使任务列表为空。

安装脚本不下载依赖，在 `.cohub/cobo/` 下安装 `bin/cobo`、`lib/cobo.mjs`、`package.json`、托管指令和三项技能：[cobo-team](./packages/cobo-cli/mod/.agents/skills/cobo-team/SKILL.md) 负责交接，[cobo-memory](./packages/cobo-cli/mod/.agents/skills/cobo-memory/SKILL.md) 整理长期记忆，[cobo-delivery](./packages/cobo-cli/mod/.agents/skills/cobo-delivery/SKILL.md) 处理卡片与文件。同目录的 `install.json` 记录文件摘要。重复运行会更新未被手改的托管副本，遇到手改冲突则停止，不替换用户根目录的指令或技能。钩子调用挂载目录里的可执行文件。

### 单进程服务

服务端使用 `COBO_AUTH_MODE=logto`（默认）。仅在服务端注入 `LOGTO_APP_ID`、`LOGTO_APP_SECRET`、稳定的随机值 `LOGTO_COOKIE_SECRET`（至少 32 个字符）和与平台匹配的 `COHUB_EXECUTION_SIGNING_KEY`。可选的 `COHUB_BASE_URL` 用于覆盖 SDK 服务地址。

平台需为 `POST /api/internal/agent/*` 回调注入短期 `COHUB_EXECUTION_TOKEN`，切勿把签名密钥或长期凭据写入 Mod 或工作区。上线前需与签发端核对[本地授权策略](./packages/server/src/auth/execution.md)：假设采用 HS256 JWT、Unix 秒级时间、匹配的用户和工作区，来源为 `turn` 或 `hook`，至少有 `space.view` 和 `file.view`。除基础文件同步外，还需 `session.view` 和 `session.prompt.fullaccess`。对话回调必须绑定签名中的会话和轮次。除 `bot-scope` 也接受记忆会话外，均须来自主会话。轮次结束钩子要么同时绑定两者，要么都不绑定。工作区级钩子令牌不对单个事件签名。401 先查签名、时间和归属，403 先查来源、权限和绑定。

将 `COBO_DB_PATH` 指向已有、可写、持久化的本地目录中的文件（默认文件名 `cobo.sqlite`）。依次运行 `bun run build` 和 `bun run start`。单个 Bun 进程在 `0.0.0.0:$PORT`（默认 `3000`）提供 API、服务端渲染和静态资源。由反向代理终止 HTTPS，并为 `/api/events`（SSE）关闭缓冲。

将反向代理对 `GET /api/workbench` 的上游读取超时设为大于该路由在 Bun 中的 180 秒空闲超时（例如 200 秒）。首次打开工作台时，服务端可能要等安装、命令探针和钩子投递完成后才开始响应。

### 沙箱内的协作命令

在已授权的主会话轮次中，向 `/mods/cobo/bin/cobo <命令>` 的标准输入传一个 JSON 对象。检查退出状态和单行 JSON 响应中的 `ok: true`。CLI 用 `COHUB_TURN_ID` 生成重试键；服务端依据签名凭据和已有绑定识别调用者，不采信输入或成员资料中的身份声明。

1. `bot list` 输入 `{}`，返回自己的 `botId` 和全队成员的标识、名称、角色、反职责。
2. `bot tell` 输入 `{"toBotId":"pm","goal":"规划反馈箱","context":"给出里程碑、验收清单和一个待拍板的范围问题。"}`，异步交给 PM。目标显示在双方对话里（最多 500 字），可选背景仅供内部使用（最多 8,000 字）。返回 `handoffId` 表示已接手，不是已完成。
3. 只有接手任务的指定轮次能执行一次 `bot report`，例如 `{"handoffId":"ASSIGNED_ID","report":"规划已写好，待确认是否发结案邮件。","artifactIds":["REGISTERED_ID"]}`。替换成实际交接标识及该轮 `artifact` 返回的文件标识，最多 12 个且不得重复；无文件可省略 `artifactIds`。回报最多 2,000 字，会唤起委托方提炼结论。

只允许同一用户名下不同成员之间交接一层。接手任务和提炼回报的轮次都不能再委派。回执丢失时，仅在原轮次用相同输入重试；换 `deliveryKey` 不会为同一目标和接收者重复派发。

委托方提炼完成后才算协作完成。轮次失败或未回报可能中断协作。若一直显示「协作中」，检查轮次结束钩子是否送达。重启不会自动重放未完成的任务，重新派发前先看是否已有回报。

### 盯办与签名 Webhook

平台需启用定时提示、动态文件钩子和 Webhook 中继。生产环境建议在服务端单独配置稳定的 `COBO_WEBHOOK_SECRET`（至少 32 个随机字节，编码为文本）。未设置时从 `LOGTO_COOKIE_SECRET` 派生；开发环境两者均未设置时使用临时随机值。轮换根密钥或更改源地址后，每个所有者都要重新点「获取地址和密钥」，同步更新发送端。这一步也会修复旧版中继钩子。

所有者主动获取的是 Cobo 接入地址和默认隐藏的签名密钥，不是平台凭据。发送端以 UTF-8 `application/json` 提交不超过 64 KiB 的正文，包含唯一的 `eventId`，重试时沿用原值。`X-Cobo-Timestamp` 填 Unix 秒数，误差不超过五分钟。用密钥原文对「时间戳 + 英文句点 + 原始正文字节」计算 HMAC-SHA256，`X-Cobo-Signature` 填 `sha256=` 加小写十六进制结果。HTTP 202 只表示已接收或重复投递，是否完成请查盯办的最近一次运行。重试与错误码见[投递协议](./packages/server/src/webhooks.md)。

服务端匿名调用 SDK 的 `space.webhooks.trigger`，只转发 `eventId`，使用每个钩子独立的中继密钥，不传发送端密钥、浏览器 Cookie 或 OAuth 令牌。内部回调仍须验证短期执行凭据。盯办摘要来自已完成的原始轮次，不参与用户记忆整理。

### 私有交付物与代理限制

沙箱内用 `deliverable write` 写入 `bots/<slug>/deliverables/`，核对成品后用 `artifact` 登记。只有 CoS 还可沿用根目录 `deliverables/`。预览和下载都要核对所有者、原消息及对应卡片。服务端将完整源文件写入打开后立即解除目录链接的私有临时文件，**发出首字节前**核对注册时的 SHA-256。内容变化返回 409，新版本需另行注册。

- `TMPDIR` 需支持 POSIX 文件语义且可写，每进程至少预留 **1 GiB 可用空间**并留有余量。注册和读取共用 8 路并发，注册及下载每件最多 128 MiB。第 9 路并发返回 429。
- PNG、JPEG、GIF、WebP 预览上限 12 MiB；支持的文本、代码、Markdown 和 HTML 上限 2 MiB。HTML 只在沙箱中静态显示文字和基本结构，不保留原样式、脚本、可点击链接或外部资源。无法预览时可下载原件。
- 源文件读入限时 60 秒，注册回调限时 90 秒，预览或下载的快照和流式传输合计限时 300 秒。代理对 `POST /api/internal/agent/artifact` 的上游超时需大于 90 秒，对 `/api/artifacts/*` 需大于 300 秒。关闭文件流和 SSE 的响应缓冲。

### 迁移、就绪条件与恢复

升级前先对 SQLite 做一致性备份，包含 WAL 状态。Drizzle 启动时执行迁移。`0001_loop_run` 新增可空的 `loops.run_json`。[0002_team](./packages/server/src/db/migrations/0002_team.sql) 为新老用户补齐 `cos` 和 `pm`，CoS 沿用 `assistants` 的原绑定。旧消息、决策、通知、盯办和交付物引用均归到 `bot_id = 'cos'`，保留原标识、历史、计划、路径和关联。共享记忆不搬迁。

启用发送端前，请所有者先打开工作台。首次经登录验证的工作区请求会初始化团队，或升级安装版本 1–3。服务端复用工作区和已保存的会话，更新托管的 CLI 和技能，核对安装的 CLI 与挂载版本是否一致，只补齐根目录缺少的 `AGENTS.md`、`memory/entries.json`，不覆盖用户内容。

1. 服务端写入并回读 `.cohub/hooks/00-turn-settled.yml`、`10-fs-sync.yml` 和已启用的文件盯办钩子（`trigger-<id>.yml`），在沙箱核对文件原文后执行 `/mods/cobo/bin/cobo probe`。新生成的 `.cohub/cobo/probe.json` 需报告成功且源地址匹配。
2. 服务端将新的随机值（nonce）写入保留路径 `goals/cobo-probe.json`，最多等待 15 秒回读 `.cohub/cobo/hook-probe.json`。只有基础 `fs-sync` 事件会记录 nonce、事件 ID、钩子路径、源地址、时间戳和两份 YAML 的 SHA-256。纯探针事件不发起 HTTP 回调。该检查证明文件事件送达，不代表真实回调已获授权。
3. `cronJobs.list` 必须能逐一匹配库中定时任务的 ID、所属成员的会话、表达式、时区和启用状态，包括已暂停的任务。初始化不会创建测试定时任务。
4. 每位成员都需要独立的主会话和记忆会话。服务端核验已有会话，逐项创建并保存缺失的绑定，回读成员资料和记忆。

全部通过后 SQLite 才写入 `ready` 和 `SETUP_VERSION = 4`。安装清单和探针的**格式版本**仍为 1。除离线模拟外，当前版本已就绪的绑定会跳过完整安装。回调不能发起初始化或升级。遇到失败时检查挂载内容、固定源地址、托管文件手改冲突、会话绑定、钩子事件和定时任务。解决冲突前先保存个人修改。重新打开工作台即可沿用已保存的绑定、发起新挑战重试。不要伪造回执、手动标记就绪或回退更高的安装版本。

### 记忆整理

主会话完成一轮用户对话后，服务端读取原始对话，去重后向该成员的记忆会话提交整理请求。记忆会话自己的结束事件、受托工作、回报提炼和盯办均不触发记忆整理。`compactFirst` 依据记忆会话最近一次符合条件的轮次完成时间和对应服务商、模型的提示缓存 TTL（秒）判断是否先压缩。`cacheTtl: "1h"` 取 `long`，其余取 `short`。TTL 缺失、无效或不可用时，改用 `COBO_MEMORY_IDLE_MINUTES`，默认 `45`，须为非负数，设为 `0` 表示符合条件就立即压缩。无可靠完成时间或仍在运行时不压缩。读取历史失败或提交被拒后，重新投递会复用同一消息 ID。

## 数据分工与仓库结构

- **浏览器**通过 `@cobo/sdk` 只访问 Cobo 同源的 `/api/*`。全队共用一份工作台快照和一条 SSE 事件流，不下发平台绑定和交接私有背景。服务端根据所有者、原消息和卡片路由答复，不看当前打开的对话。
- **SQLite**（Drizzle + `bun:sqlite`）：持久化整个目录，包含 WAL 相关文件。库中保存经 AES-GCM 加密的 Logto 会话、用户、成员资料与绑定、消息、决策、通知、盯办、交付物引用、交接记录和回调去重记录。浏览器只通过 HttpOnly Cookie 持有会话 ID。
- **SpaceFS**：每位用户一个私有工作区。根目录 `AGENTS.md` 和 `memory/entries.json` 共享，各成员在 `bots/<slug>/` 下按需使用自己的 `AGENTS.md`、`memory/entries.json`、`goals/` 和 `deliverables/`。旧版根目录 `goals/` 和 `deliverables/` 归 CoS。记忆盯办覆盖共享和本成员专属记忆，交付物盯办只看本成员。服务端检查文件版本并在冲突时重试；沙箱 CLI 使用 `flock` 加锁并原子替换文件。

| 路径 | 职责 |
| --- | --- |
| `apps/web` · `packages/ui` | TanStack Start / React 工作台与共享 StyleX 组件 |
| `packages/protocol` · `packages/sdk` | Zod 协议、类型化 API 客户端和 SSE 事件接收 |
| `packages/server` | Hono 路由、认证、存储、Cohub 适配器与 Bun 入口 |
| `packages/cobo-cli` | 沙箱 CLI、Mod 打包与钩子回调 |
