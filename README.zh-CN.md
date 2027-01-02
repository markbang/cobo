# Cobo

[English](./README.md)

Cobo 是你的个人团队。可以先找 **CoS**，也可以直接与其他成员对话。每位成员都有独立的对话、交付物和盯办，全队的待拍板事项和提醒汇集在「动态」里。

- **CoS · 幕僚长**：整理简报、排优先级、权衡方案，委派工作后提炼结论。详细产品规格、里程碑拆解和迭代跟踪交给 PM，最终决定留给你。
- **PM · 产品与项目经理**：精简需求、定范围、写验收标准、跟进项目风险。不代管私人日程，也不裁定跨项目的优先级，这些事请找 CoS 统筹。

**部署模式。** [Agent 任务](#agent-任务)在每位用户自己的工作区执行工具、交接任务和自动盯办。[直聊模式](#直聊模式)只读。`full` 使用独立的签名回调协议和 Mod，离线演示使用预设规则。本地测试不验证线上凭据或交付。

**Personal Agent 指令。** Agent 安装和 `full` 初始化都把同一份 [SYSTEM.md](./packages/cobo-cli/platform-mod/.agents/SYSTEM.md) 装到 `/workspace/.agents/SYSTEM.md`，用 Cobo 的成员分工、工具和核验规则替代平台默认指令。两种模式各用原有的交付协议。仅挂载 Mod 不会加载此文件。准备工作区时，缺失则安装，相同则不写；只有托管文件的 `system-v1` SHA-256 与首个换行符（LF）后的全部字节匹配时才升级。遇到自定义文件、空文件、手改内容或符号链接会停止，请所有者确认并移走冲突项后重试。

服务端出现 `cobo.agent_preflight_failed setup` 时，先检查 Mod 挂载和 CLI，再请所有者确认 `.agents` 和 `SYSTEM.md` 是否存在链接或手动修改。仅凭这条日志不能判定文件冲突。

## 无需凭据的本地演示

使用 Bun ≥ 1.5.0 和 Node.js 24，在仓库根目录执行命令。集成测试还需要带 `sh`、`bash`、`flock`、`cmp` 和 `sha256sum` 的 Unix 环境。

```sh
bun install --frozen-lockfile
COBO_AUTH_MODE=dev bun run dev
```

打开 <http://127.0.0.1:5173> 并登录。Vite 将 `/api` 和 `/w` 转发到 `127.0.0.1:3000`。在「设置 → 语言」切换简体中文或英文。

### 体验作品卡

在 `COBO_AUTH_MODE=dev` 下，给任意成员单独发送「作品」或 `Work`，收到公开示例（`morning-walk`）；再单独发送「私密作品」或 `Private work`，收到受限示例（`private-walk`）。请原样发送，不加标点。在对话和「交付物」里分别预览，再复制链接到未登录的浏览器打开：公开作品能直接看，受限作品会提示登录。这些示例只在本地模拟，不会在线发布。

### 体验一次协作

1. 给 CoS 发送「产品规划：为团队做一个轻量反馈箱，拆里程碑并写验收标准」。PM 在后台接手，两边对话都能展开 **CoS → PM** 协作卡。等状态变成「已回报」，看 CoS 提炼的建议：先做站内结果，若提交人找不到结果、需要追问，再考虑邮件。
2. 展开回报或点「查看 PM 的对话」。PM 实际写入并登记三份文件：`反馈箱产品规格.md`、`验收清单.csv` 和 `里程碑.html`。可以预览、下载，检查断网重试和多人同时认领时如何验收。
3. 切回 CoS，点「待拍板」（有待决事项时「动态」的入口）。在全队收件箱里回答 PM 提出的一个问题：**首版要发结案邮件吗？** 和直接点原卡片一样，答复会回到 PM 对话。切到 PM，刷新检查结果。
4. 给 PM 发送「每周五复盘反馈箱进度和风险」。默认时间为 **每周五 16:00（上海时间，`Asia/Shanghai`）**，可以改时间，或改为每周一、工作日、每天。**只有在原跟进卡上确认，才会创建归属 PM 的定时盯办。** 在「盯办」中立即试跑或暂停。演示统计 PM 名下各项目的登记文件和待拍板事项，不含时间安排确认卡，不能据此认定项目进度或验收通过。

也可以直接给 PM 分别发送「写一份反馈箱 PRD」「帮我定反馈箱首版范围，哪些可以先不做？」「对比反馈箱里程碑」，试试生成规格、多选和方案对比。

### 切换和自定义成员

- 桌面端从侧栏选成员，手机端点当前成员名旁的箭头。「交付物」和「盯办」默认显示当前成员，可切到「全部」。「动态」始终显示全队事项，并标明归属。
- 编辑当前成员，或点「新建成员」。选头像，填写名称、固定标识（如 `editor`）、一句话角色、工作指令和反职责。比如让编辑精简文稿，但不对外发布。标识在团队内唯一，创建后不可改；限 2–32 位小写字母、数字和短横线，以字母开头，不能以短横线结尾。
- 你可以在成员资料中自定义每位成员的头像，未配置时沿用内置预设。`still` 只接受单张静态图；`idle`（含 `done`）、`thinking`、`working`、`waiting` 和 `error` 可用静态图、动图或循环短视频。对应状态未配置、加载失败或开启减弱动态效果时，优先显示 `still`，不可用则显示预设。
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

## 写请求重试与刷新

- 发消息、操作卡片、新建或试跑盯办、新增记忆和新建成员可选传 SDK `WriteKey`。`Idempotency-Key` 与 `X-Cobo-Viewer` 两个请求头须同时提供或同时省略。幂等键按登录用户隔离，已提交的请求用原键重试只返回最新快照，不重复执行。同键改操作、目标或规范化后的载荷返回 409。主动再发相同文字也用新键。
- 浏览器按成员分别排队，依次发送消息。`sessionStorage` 可用时，按账号仅暂存待确认消息的键、成员标识、原文和时间戳，不存凭据。刷新后，当前标签页先用首份快照核对未满 15 分钟的消息，仅对未确认项用原键续发一次。Agent 自动续发须已有有效的执行授权。存储不可用时，队列仅保留在内存中。
- SDK 默认超时 30 秒（`timeoutMs`），覆盖 JSON 正文读取，不限制 SSE 或文件流的持续时间。SDK 不自动重试写请求。超时不代表写入失败。若无法确认远端是否已创建会话、创建定时任务或提交盯办试跑，原键重试可能返回 503 而不重复执行。换新键前先核查远端状态。

## Agent 任务

### 执行任务与授权

首次发消息、确认卡片或操作盯办时，浏览器会询问是否允许**所有成员**在你的专属工作区执行命令、读写文件，成员间可互相派活。仅登录不会安装扩展。首次授权执行任务时，共享只读 Mod 会挂到 `/mods/cobo`，工作区将短暂重启。如果受阻，请等在途任务结束并核对挂载和 Save 读取权限。「设置 → 撤销此浏览器的执行授权」只清除此账号在本浏览器的选择，已启用的盯办需另行暂停。

问 PM「反馈箱首版哪些功能可以先不做？」可在对话里看结论；需要下载时说「把验收清单保存成 CSV 文件」。也可以请 CoS 交给 PM 评审范围并汇报，在双方对话里展开交接记录。直接在原卡片或「动态」的待拍板事项中作答，答复会回到出题成员。卡片只收集选择，不代表一揽子授权，也不会自动创建盯办。

**Agent v3** 使用原生 `agent` / `full_access`，不降级为直聊。主会话（包括交接和 worker 唤醒）默认使用 `gpt-6.3-astra`、`high`、`400000` 上下文。空闲会话符合条件时，提示缓存过期后请求先压缩上下文，取不到 TTL 时按 45 分钟判断。

授予执行权限后，选中一位成员。点头像打开「设置」，点一次「重置上下文」，看到「上下文已重置。」再关闭。这只重置该成员的上下文，不发消息，也无需重新授权。对话、附件、作品、记忆和待拍板事项都保留。要接着做之前的项目，可以说「安卓那个继续」，成员能查项目进度和当时的原话。

该成员正在回复、执行盯办，或正在处理后台任务或同事发回的结果时，暂时不能重置。只是在等后台任务返回时可以重置；委派尚未回报时，双方都可以重置。若原上下文因故障不可用，进行中的任务可能失败。故障恢复时中断的已提交盯办会显示本次运行失败，但不计入自动暂停的失败次数。后续检查使用新上下文，不重放这次运行。详见[上下文工作原理](./docs/session-context.md)。

成员忙时也能继续发消息、回答卡片，不用等交接、后台任务或盯办结束。比如 PM 正在整理验收清单，你可以追发「只列阻塞上线的问题」。如果追发并入当前任务，PM 会先简短确认，再按新要求交付一次。若上一轮刚好结束，这条消息会进入下一轮，无需重发。

模型直接输出的文字是**私密工作笔记**。v3 任务（`"delivery":"cli"`）只有主会话能显式发送消息（`cobo say`）、选项卡（`cobo card`）、作品（`cobo work`）、文件（`cobo artifact`）和提醒（`cobo notify`）。全队动态通过 SSE 更新。长任务一轮可发多条消息；检查成功但无事可报时，静默结束，不留空白气泡。请求中断只显示错误，不展示私密输出。重试前先核对已有交付。

### 打开和分享作品

试着对任意成员说「做一个能开始和暂停的倒计时小工具」。已授权执行任务后，成员会直接制作、在 Cobo 发布并发来作品卡，无需再点确认。发布作品需要平台用户名。如果还没有，请自行设置，成员不会代你设置或更改。

- 新作品默认**工作区成员可见**（`space`），适合可与成员分享、但不希望公开展示的非敏感内容。可以在对话或「交付物」里预览，在新标签页打开，或点「复制链接」。复制、转发链接不会改变权限，访问者仍需登录且有该工作区的访问权。
- 如果希望任何人无需登录就能打开，请明确要求「做一个公开网页」或「给我可分享的链接」（`public`），再从卡片复制本站链接分享。只适用于非敏感作品。更新作品时，除非明确要求修改，否则保留原可见范围。

**`space` 不是加密的私有存储。** 本站两个作品页入口都会校验访问权限，但拿到静态资源直链的人无需登录就能读取对应内容。即使选了 `space`，也不能把私密或受限的原始数据、可识别个人身份的内容或凭据作为作品发布。请先脱敏；如需取回有权访问的原件，请改用私有附件。任何情况下都要移除凭据。

卡片只存作品标识和摘要，不存上游地址。Cobo 通过 `/w/:workId` 实时解析当前版本，有规范地址时跳转到 `/w/:username/:worldSlug/:workSlug`。网页应用和画板在沙箱框架内运行，图片、音视频、UTF-8 文本和 Markdown（文本类最多 2 MiB）在作品页直接展示。

### 私有附件与外链

「把这个公开项目打包发我试试」已经授权下载公开源码、本地构建并私发给你。授予任务执行权限后，这几步无需再点确认卡。只有没有合理默认选项，或需要批准有风险的操作时，成员才会请你拍板。这句话不授权转发给别人、对外发布、推送远端、花钱或删除你的数据。构建成功不代表已安装或通过真机测试。

电脑、手机都可以直接点工作台附件下载原件，仅限本人访问。支持的文本和代码最多可预览 2 MiB（HTML 只在沙箱内静态显示），PNG、JPEG、WebP、GIF 最多可预览 12 MiB。超出预览上限的文件、安装包、压缩包和 PDF 只提供下载。

消息和卡片原样保留 `/workspace`、`cobo say`、UUID 和 HTTP(S) 链接等示例。引用路径或命令不会添加附件，也不授予访问权限。

### 沙箱 CLI

在用户沙箱运行 `command -v cobo`、`cobo --help` 或 `cobo spawn --help`。以下是已授权主会话中的独立操作示例。文本或 JSON 用引号包成单个参数，也可通过 UTF-8 标准输入传入。将 `<id>` 等占位符换成实际返回值。检查退出状态和 JSON 结果；命令失败不能改用模型直接回复。HTTP 请求失败时只报告 `callback_http_<状态码>`，不显示响应正文。

```sh
cobo say '我先核对首版范围。'
cobo card '{"version":1,"fallback":"首版先做搜索还是导出？","component":{"kind":"decision","title":"首版先做哪项？","options":[{"id":"search","label":"搜索"},{"id":"export","label":"导出"}]}}'
cobo inbox
cobo preferences set '{"locale":"zh-CN","theme":"system","notifications":true}'
cobo bot list
cobo bot create '{"slug":"editor","name":"编辑","role":"文字编辑","instructions":"精简文稿。","antiJobs":"不对外发布，审批交给 CoS。","avatar":"mint"}'
cobo bot update '<own-slug>' '{"avatar":"indigo"}'
cobo memory list --scope shared
cobo memory search '时区' --scope shared
cobo history search '安卓' --bot pm --context 2
cobo artifact list
cobo notify '请审阅草稿' --delivery silent
cobo notification list
```

- **头像**：成员只能改自己的头像，包括 `cobo bot update` 中的预设。`cobo avatar set <slot> <path>` 和 `cobo avatar reset [slot]` 仅限该成员 Agent 主会话中正在执行的工作台轮次。文件须为本轮 `outputDir` 直属的普通文件，如 `'<outputDir>/portrait.png'`。重置时省略槽位即恢复内置预设。须核对退出码为 0、`ok:true` 且 `botId` 与调用成员一致。
- [交互卡](./packages/cobo-cli/platform-mod/.agents/skills/cobo-decision/SKILL.md)必填 Markdown `fallback`。`decision`、`comparison`、`multi` 和 `brief` 进入待拍板列表；`options` 仅提供快捷回复。用 `cobo preferences get` 查看设置，`cobo notification read <id>` 标记提醒已读。
- [作品](./packages/cobo-cli/platform-mod/.agents/skills/cobo-work/SKILL.md)：`cobo work countdown --file '<outputDir>/timer.html' --title '倒计时' --visibility space`。将 `<outputDir>` 替换为当前轮次的工作区相对目录。目标三选一：新文件、内含构建好的 `index.html` 的 `--dir '<outputDir>/site'`，或运行中的专用应用（`--port 3000` 或 `--port 5173`）。可加 `--subtitle '点击开始或暂停'`、`--hide-header`。新建时选用 `--visibility space`，只有明确要求公开分享时才用 `--visibility public`。更新同一作品时复用 slug，省略可见性则保留原权限。退出码为 0 且返回 `messageId`、`blockId`、`workId` 才表示已发卡。交接时用标题概述，不当附件回报。需要引用作品时，将返回的标识填入 `[倒计时](/w/<workId>)`。
- [私有附件](./packages/cobo-cli/platform-mod/.agents/skills/cobo-delivery/SKILL.md)：v3 在当前轮次的 `outputDir` 下逐个核验直接写入的新文件，只用 `cobo artifact '<outputDir>/试用版 1.2.apk'` 登记（替换为实际工作区相对路径）。退出码须为 0 且返回 `artifactId`。不得改用公开上传或让用户执行命令取件。每件最多 **128 MiB**，支持 APK、ZIP、tar.gz、桌面安装包、Office 文档、图片和 UTF-8 文本等。预览或下载会在发送首字节前重验 SHA-256。原地复核仅适用于符合条件的旧版失败记录，不适用于 v3 私密轮次。
- [交接](./packages/cobo-cli/platform-mod/.agents/skills/cobo-team/SKILL.md)：先查分工和反职责。`cobo tell pm '评审首版范围' --context '两位工程师，一周'` 唤起 PM。目标和回报可见，背景不公开。拿到 `handoffId` 表示已接手，不代表完成。发起方可用 `cobo steer <handoffId> '重点看重试'` 纠偏在途任务。只有接手的指定轮次能 `cobo report <handoffId> '建议推迟导出'` 一次，每份本轮登记的文件可附一个 `--artifact <artifactId>`。发起方被唤醒核对结果，按需用 `cobo say` 汇报。只允许交接一层，**每个发起轮次最多 8 次交接**，已占位但派发失败也计入。不可派给自己，原样重试复用原名额。受托、回报汇总和 worker 唤醒轮次不可再派活或开 worker。
- [并行任务](./packages/cobo-cli/platform-mod/.agents/skills/cobo-parallel-work/SKILL.md)：将独立子任务拆到私有会话，例如 `cobo spawn --model deepseek-flash '核对日期'` 和 `cobo spawn --model gpt-6.3-astra --thinking-level high --context-window 400000 '核对合计'`。选用已开放的模型，可指定 `--provider`，只影响当次 worker。用 `cobo worker list`、`cobo worker get <workerId>` 查看，用 `cobo worker steer <workerId> '只核对三月'` 纠偏。worker 不进团队列表，只能用一次 `cobo wake '结果或阻塞原因'` 回报给绑定的主会话。未回报不算成功。
- [盯办](./packages/cobo-cli/platform-mod/.agents/skills/cobo-loops/SKILL.md)：先确认负责人、触发条件和提醒标准。在「盯办 → 新建盯办」或所属成员的主会话里选择定时、文件变更（记忆或交付物）或签名 Webhook。例如 `cobo loop create '{"title":"检查待拍板事项","trigger":{"kind":"schedule","cron":"0 9 * * 1-5","timezone":"Asia/Shanghai"}}'`。用 `cobo loop list` 查看，`cobo loop run <id>` 试跑，`disable` 暂停，`enable` 恢复。`cobo loop webhook <id>` 不返回密钥，请在工作台点「获取地址和密钥」。查看最近一次运行结果，不要把提交当完成。连续失败 3 次会暂停该盯办并通知所有者，排查后再启用。例行检查不会把私密文字转成公开摘要。

### 部署与回滚

沿用[直聊模式](#直聊模式)的 Logto 登记、构建和运行时密钥，改用 `COBO_INTEGRATION=agent`。`COHUB_SPACE_ID` 设为真实服务宿主，`COBO_PLATFORM_MOD_SPACE_ID` 指向另一个私有 Mod 工作区，两者均不运行用户任务。为用户开放最新 Save 的读取权限，并在各自工作区授予会话、原生提问、命令、任务状态、文件、挂载、应用发布及所需定时任务和钩子权限。将 `/w/*` 转发到同一台 Cobo 服务，未登录访客也能访问该路由。使用 Webhook 时，在服务端配置稳定的 `COBO_WEBHOOK_SECRET`，遵循[签名投递协议](./packages/server/src/webhooks.md)。

**发布前固定回调地址。** CLI 只使用 [`tools/origin.ts`](./packages/cobo-cli/platform-mod/tools/origin.ts) 中的可信发布地址。部署到别处时，部署者须将该文件中的地址改为浏览器和沙箱都可达、与 `COBO_ORIGIN` 完全一致的 HTTPS 源，再单独发布匹配的 Save。不接受运行时指定地址，不跟随重定向。发布 [`platform-mod/`](./packages/cobo-cli/platform-mod/) 内全部内容，包括隐藏目录和兼容工具，**不要**用 `full` 的 CLI 构建产物。沙箱需有 Node.js 26、Bash、`flock` 和位于 `PATH` 的可写目录 `/home/node/.local/bin`。安装脚本写入 `/home/node/.local/bin/cobo`；空闲时准备任务会重复执行安装并检查路径和帮助。工作期间追发需已挂载正确的 Mod，不重复安装。遇到非托管的同名命令请先移走。

仅 Agent 开放 `POST /api/internal/cli/:action`，使用平台短期 `COHUB_EXECUTION_TOKEN`，不使用浏览器或宿主凭据，也不依赖本地签名密钥。服务端向 Cohub 核实真实用户、比对已就绪的工作区绑定；轮次回调核验所属会话和活跃轮次，钩子另验来源与事件绑定。回调不能新建或初始化工作区，记忆会话不能使用 CLI。

1. **每次切换前**，暂停盯办和外部发送端，停止接收新任务，等在途对话、交接、worker、记忆整理和回调全部结束。停掉单进程，对 SQLite 做包含 WAL 状态的一致性备份。保留原域名、Logto 应用、密钥和本地 `COBO_DB_PATH`（默认 `cobo-direct.sqlite`，不用 NFS 或 `full` 库）。
2. **从 `direct` 或旧 Agent 原址升级**：先发布兼容 v2/v3 的 Save，核对挂载文件和托管的 `SYSTEM.md` 与发布版本一致，再启动新服务。启动时自动迁移，包括 `0003`（旧版请求摘要）、[`0004_workers`](./packages/server/src/db/migrations/0004_workers.sql)、[`0005_artifact_size`](./packages/server/src/db/migrations/0005_artifact_size.sql)（文件字节数，可空）、`0006_message_work`、`0007_context_epochs` 和 `0008_history_index`。为历史消息建索引预留时间和磁盘空间。[`0009_write_receipts`](./packages/server/src/db/migrations/0009_write_receipts.sql) 仅新增回执表和索引，不改写历史消息。[`0010_bot_avatars`](./packages/server/src/db/migrations/0010_bot_avatars.sql) 按用户、成员和槽位单独存放媒体，不改原预设。重新打开工作台可继续初始化，复用已有绑定，只补缺失项。
3. **在途工作未排空，不得回滚。** 完成第 1 步后，在**同一份最新数据库**上先恢复上一版服务（`abd1fe8`），再恢复配套旧 Mod。完整保留 `bot_avatars` 表，旧服务只显示预设，重新升级后再读取自定义媒体。

   **仅适用于回退到更早的 `8a29142`**：保留回执，该版服务会忽略它们，不能据此去重。不要跨版本重发待确认请求。

   **仅适用于回退到更早的 `83f6609`**：该版本初始化时会把跨轮换的在途交接和已回报但仍等原主会话处理的 worker 标为 `failed`。保留新增表、索引、触发器、绑定和工作区文件。换新前的卡片和附件仍可见，[重新升级](./docs/session-context.md#upgrade-and-rollback)后才能答复旧卡、打开旧附件。

4. **仅适用于早期 v3 → v2 切换**：完成第 1 步后，在**同一份最新数据库**上恢复 `558b592` Agent 服务和兼容 v2 的 Mod。保留 `workers` 表、`artifacts.size` 列及全部主会话、记忆会话绑定，不拆绑定、不回退迁移、不混跑版本、不用旧快照覆盖新数据。v2 期间保持 v3 盯办暂停。**仅 v2 文件交付**：限一个非空 UTF-8 文件（≤2 MiB），文件名由 1–80 个汉字、英文字母、数字、短横或下划线组成，再加 `.md`、`.csv`、`.html`、`.json` 或 `.txt`。使用离线检查，不走 v3 登记。
5. **恢复接流前核验**：检查原址访问、登录、用户与消息数量、历史对话与绑定、记忆、文件下载和一次新回复。v3 还要在隔离测试工作区验证 `PATH`、显式投递、静默结束和一次交接，再恢复盯办。若切换上下文时进程崩溃，恢复盯办前先[核对定时任务归属和启停状态](./docs/session-context.md#interrupted-schedule-changes)。

`direct` 仍是手动只读选项，不是自动降级。[离线解绑与恢复指南](./packages/server/scripts/memory-rollback.md)仅适用于更早的 **v2 ↔ `d141164`** 切换，本次发布不使用。

### Agent 记忆

- 使用「记忆」面板或[记忆命令](./packages/cobo-cli/platform-mod/.agents/skills/cobo-memory/SKILL.md)：`cobo memory list`、`remember`、`edit <id>`、`forget <id>` 默认操作本成员的专属记忆，加 `--scope shared` 操作共享记忆。`learn` 静默记录核实过的个人陈述，`log` 追加个人工作日志。独立的只读记忆整理会话使用 `low` 和 `100000` 上下文。
- 面板和工具使用同一份文件：团队共享 `memory/cobo.json`，成员专属 `bots/<slug>/memory/cobo.json`。专属按角色划分，不是操作系统级隔离。服务端按版本写入、回读并推送更新。主任务按需附带少量偏好提示（合计不足 2 KiB），不再附上完整记忆。`cobo memory search` 只查现有记忆；`cobo history search` 查可见对话，仍可找到过去提及已忘记条目的原话。记忆文件不算交付物。
- 不用先说「记住」。普通对话里明确说出的长期事实、好恶、做事规则和长期决定，成员可静默记在自己的专属记忆里。比如「我每周五都在杭州办公，下周会议怎么安排？」可留下前半句。问题、临时要求和猜测不算偏好，只有明确要求团队共享才写入共享记忆。
- 用户轮次成功结束后，独立的只读原生 Agent（`read_only`）核对当轮用户原话与本成员最近的专属记忆，不从回答里提取事实，也不依赖前台先调用工具。服务端逐字核验，最多采纳 3 条；已写入的不重复添加。只有用户明确更改长期规则、同一主题唯一的旧条目已展示且原文和版本仍一致时，才可替换该专属条目。后台不能删除或修改共享条目，调用工具的结果不予采纳。筛选后没有证据时跳过模型调用，仍刷新记忆并记录已核验的文件交付；后台失败不影响已完成的回答。
- 记忆文件损坏或超出大小限制时，只有对应范围暂不可用。工作台、对话和其他记忆仍可使用。Cobo 不再带入该范围的旧记忆，保留原文件并拒绝对该范围的写入（HTTP 503）。修复文件或恢复有效副本后，重新打开工作台即可。
- 记忆不会自动打码，请用示例代替真实的秘密信息。忘记后移除条目，只保留规范化文本的哈希，阻止相同文本被自动写回。**不会**清除历史对话、旧请求或备份。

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
- **头像**：`BotProfile.avatar` 仍为预设。可选的 `BotProfile.appearance`（`AvatarSet`）只将已配置的 `AvatarSlot` 映射到 `AvatarMedia`（`{id, mime}`），不含原始字节、路径或 URL。`avatarUrl(id)` 指向仅限已登录所有者访问的 `GET /api/avatars/:id`（支持字节范围请求，启用严格 CSP、同源 CORP、`nosniff` 和 `private, no-store`）。替换或清除后原标识失效。
- **头像写入**：`setAvatar(slug, slot, file, viewerId)` 通过 `PUT /api/bots/:slug/avatar/:slot` 发送原始 `Blob`。`resetAvatar(slug, viewerId, slot?)` 使用 `DELETE /api/bots/:slug/avatar[/:slot]`。两者均发送与登录用户匹配的 `X-Cobo-Avatar-Owner`，返回 `WorkbenchSnapshot`。服务端核对声明的 `AvatarMime` 与文件内容。**单文件上限 5 MiB**（`AVATAR_MAX_BYTES`）。图片限 PNG、APNG、JPEG、WebP 或 GIF；视频限 WebM 或 MP4，不超过 10 秒且不含音轨。
- **SQLite**（Drizzle + `bun:sqlite`）：持久化整个目录，包含 WAL 相关文件。库中保存经 AES-GCM 加密的 Logto 会话、用户、成员资料与绑定、消息、决策、通知、盯办、交付物引用、交接记录和回调去重记录。浏览器只通过 HttpOnly Cookie 持有会话 ID。
- **SpaceFS**：每位用户一个私有工作区。Agent 记忆使用上文的 `cobo.json`。成员资料同步到各自的 `bots/<slug>/ROLE.md`，需要跨轮跟进的项目记录在同目录的 `STATE.md`。`full` 模式下，根目录 `AGENTS.md` 和 `memory/entries.json` 共享，各成员在 `bots/<slug>/` 下按需使用自己的 `AGENTS.md`、`memory/entries.json`、`goals/` 和 `deliverables/`。旧版根目录 `goals/` 和 `deliverables/` 归 CoS。记忆盯办覆盖共享和本成员专属记忆，交付物盯办只看本成员。服务端检查文件版本并在冲突时重试；`full` 的沙箱 CLI 使用 `flock` 加锁并原子替换文件。

| 路径                                 | 职责                                                         |
| ------------------------------------ | ------------------------------------------------------------ |
| `apps/web` · `packages/ui`           | TanStack Start / React 工作台与共享 StyleX 组件              |
| `packages/protocol` · `packages/sdk` | Zod 协议、类型化 API 客户端和 SSE 事件接收                   |
| `packages/server`                    | Hono API、`/w/*` 作品页、认证、存储、Cohub 适配器与 Bun 入口 |
| `packages/cobo-cli`                  | 沙箱命令、作品交付技能、Mod 打包与钩子回调                   |
