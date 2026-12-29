# 同砚 · DSH 跨对话协作（v1.7.3）

同砚把开发会话、审查会话、任务过程、修改和结果放在同一视图。每项委派都有持久任务编号；排队、投递、进度、完成和回传分别记录。

仓库当前版本：**v1.7.3**（发布版；见 `package.json` 与 [CHANGELOG.md](./CHANGELOG.md)）。发版流程：更新 `package.json` 版本和 `CHANGELOG.md` 对应条目、确认 README 版本，再运行 `npm run version:check`；`npm pack`/`prepack` 会自动执行同一检查。运行时版本由 `version.js` 从 package.json 读取，设置页标题与工具状态显示。

当前状态：v1.3 / v1.4 / v1.7.3 同砚侧已实现并通过复审；完整单测 458/458、隔离 UI 验收 146/146（DSH 0.3.0-rc.5 实际前端 React 19.3.1）、双宿主 Host HTTP 合同通过；打包清单只包含运行文件。v1.7.3 修复按工作区策略表单：改为下拉选择工作区（显示标题/路径，不再手填 UUID），全局设置页不再显示“当前工作区未确认”；v1.7.2 新增重启后未回传会话自动续接（仅对带 startup-recovery 证据的 delivery-unknown 任务发“继续并回传”消息，不重发原 prompt，最多 3 次，写任务归档/目标运行中/不可用时保持待核实）；v1.7.1 新增按工作区策略 `workspacePolicies`（enabled / proactivity / maxAutoCollabPerTask，缺省继承全局；设置页显示当前工作区生效策略与来源），`enabled:false`/manual 只拦截隐式自动派发，宿主显式请求仍可用；并补齐 stop 的 AbortSignal 快速返回与公开 stop/stopped 事件类型；v1.7.0 补齐总控闭环：blocked/stalled 转 delivery-unknown、任务停止与 stopped 终态、dispose 在途清理、自动协作预算硬护栏（autonomy-limit / autonomyBudget）、再委派保真（角色/权限/范围/仓库/roleTag/模型路由）与清理前预览；v1.6.1 新增同砚协作会话回传前自动续跑（max-tokens/interrupted，最多 3 次，仅同砚派发任务），并加固旧异常清理（保护 sent 未消费回执、服务端时钟、updatedAt 竞态校验）；v1.6.0 明确双定位（跨对话协助 + 一个对话统领管理其他对话）：固定协作移出设置页，任意观察会话可直接取消固定（原发起会话归档也能管理）；v1.5.10 在历史档案新增「清理旧异常记录」按钮（确认后仅清理超过 24 小时且无待处理回执的 failed/delivery-unknown 旧任务，不删除会话上下文或报告）；v1.5.9 新增 `maxAutoCollabPerTask`（默认 0=不限制；正整数时每任务自动协作次数受该上限约束），与四档热情度 `collabProactivity`（manual 仅主人明确要求才使用 / low 按需 / normal 默认平衡 / high 积极按需）一起在设置页可切换、保存后下一次提示词组装即时生效；v1.5.7 新增“归档会话中默认隐藏同砚对话”开关（默认开启，可在同砚设置中关闭后恢复显示；只隐藏显示，不删除/不取消归档）；v1.5.6 修复旧失败/交接待核实任务永久滞留当前视图：无待处理回执且超过 24 小时自动归入历史档案并从异常统计排除（记录保留可查）；v1.5.5 加固只读参考根：拒绝 home/DSH home/敏感目录与凭据文件、真实路径解析阻止 symlink/junction 逃逸（只读边界仍限于文件读/搜工具，shell/ops_inspect/MCP 非 OS 沙箱）；v1.5.4 新增 failed 终态自动通知、可配置只读参考根（只扩读不扩写）、delegate 自动生成路由池回落、内置角色独立模型路由（provider/model/effort/候选；角色管理可逐角色配置，显式 modelRoute 仍优先）；v1.5.3 修复 DSH 0.3 自动重试/压缩吞没上游错误导致路由不切换的问题，加入 request-error 前置拦截、5 分钟恢复总时限与 failed 终态；v1.5.2 移除公开仓库的默认路由池/个人 provider 与模型名单，路由只使用用户设置；v1.5.1 新增同砚发起会话默认完全权限设置、内置角色默认 read/write 可调，以及首屏快照加载优化；v1.5 的 `sessionApi.tasks.get` 安全公开任务读取、`roleSessions` `display` 能力与 `delegateRoleTag` 能力声明保留；经纬仓库由其负责方同步，本仓库不改经纬代码。

高版本适配：DSH 0.2.2-rc.5（当前安装）与 0.3.0-rc.5（refs）双宿主均完成插件 ESM 加载/fetch RPC/任务读取/通知消费验收；0.3.0 的 Cordis 4.2.1 root 访问、关键服务方法（sessionController/workspaceRegistry/agentPresets/llm/sessionQuery/workingDirectory）与客户端 `slots.inject`/`register`、`settings.section`/`conversation.view` 槽位经源码核对保留。同一 `client.js` 在 React 18.3.1 隔离浏览器桥下通过 138/138；在 DSH Desktop 0.3.0-rc.5 实际携带的 React 19.3.1 动态模块分块下同样通过 138/138，实际桌面进程已加载同砚 1.5.1（`collab_status` 正常，启动后无同砚相关崩溃）；高版本完整桌面整机 UI 仍以隔离样本 RPC 验收，非真实任务库端到端。

角色能力：`collab_spawn` 支持 `review` / `develop` / `research` / `verify` / `docs` 内置角色与启用的 `custom.<slug>` 自定义角色。默认权限：`spawnPermissionPreset` 默认 `danger-full-access`（可在设置页切换 `workspace-write`），仅作用于同砚发起的协作角色会话；内置角色默认 read/write 可在“角色管理”分别调整（`roleDefaultAccessModes`），自定义角色由“角色管理”维护（严格 schema、软删除保留历史且不复用 ID、建议范围仅 UI 预填、`modelRoute` 仅作用于新 spawn 会话）。`collab_delegate` 可选 `roleTag` 只作展示/审计；角色默认不替代任务显式权限，`write` 始终要求显式绝对 `repoPath` 与合法相对 `writeScopes`；legacy `collab_review`/`review/create` 旧行为保留。架构决策见源码仓库 `docs/adr/0001-collab-roles-v1.3.md` 与 `docs/adr/0002-collab-bridge-v1.5.md`（生命周期文档只随源码仓库保留，不随运行包发布）。

失败/中断只读委派会自动重排续跑（写任务与无来源归档目标保持保守）；旧记录缺 `accessMode` 按只读处理，fallback-only 旧审查元数据按通用只读派发恢复。自动重跑兜底只使用用户在设置页“路由池”逐行填写的 `provider/model`；代码不内置任何厂商/模型默认名单，路由池留空时不会自动兜底。旧任务的 fallback 路由在派发前按当前目录和当前设置刷新。归档等待统一按 `temporaryArchiveMinutes`（默认5分钟已由当前设置采用，旧 `reusedArchiveHours` 只读忽略），审查会话自动命名为“审查：<源会话标题>”并已回填旧记录，新开审查会自动立即归档同来源旧审查对话。发布说明与能力边界见本文件及 [CHANGELOG.md](./CHANGELOG.md)。

## 入口与视图

在任意对话顶部打开「同砚」，默认按协作关系（来源 → 审查者）归组，同一关系的多次任务合并为一张卡片，显示来源、审查者、当前任务、已完成次数和最近状态；可切换「逐任务」视角查看单条任务。当前对话只影响第一次选中项，全部工作区中的协作仍可浏览和筛选。「当前会话」筛选没有任务时仍保留筛选栏，可直接切回「所有会话」，无需刷新。

顶部统计栏展示进行中、排队、需要处理（异常、待核实、回传未安全确认）与今日已完成数量，并提供固定协作和历史档案入口。完成或取消的任务默认移入历史档案，不再占据当前视图；等待处理、异常、待核实或回传未完成的任务始终保留在当前区，不能被历史筛选隐藏。历史可搜索、查看报告和再次委派；历史保留策略只影响默认展示，不删除任务、上下文、报告或事件。

左侧条目按标题、参与关系、状态和时间分行展示并保持可读间距；长列表在栏内滚动，移动端按钮可横排。主题保留墨蓝书房、宣纸青墨、烟青磨砂三种并记住选择。

## 审查、任务与设置

发起审查时，从全部工作区选择被审对话和已有审查对话（或自动新建）；目录显示标题、路径、忙闲和不可用原因，服务端会再次核对所选目标状态。当前页面只影响初始优先项，不改变用户选择。来源可以属于与代码目录不同的工作区。

「被审代码目录」默认取来源对话当前执行目录，填写相对/绝对代码路径可覆盖它；「对话所属工作区」以官方 `workspaceRegistry.sessionIds` 登记为准。代码 `repoPath`、执行工作目录 `cwd` 与会话工作区归属分开保存。自动新建的审查会话固定挂载 `dsh-stack`，沿用来源实际工作区归属，保留来源未归属语义；源码目录需要时由审查者通过 `working_directory` 切换。预设或模型无法核实则失败，不退回默认模式。手选已有审查目标时沿用目标自身的归属、模型、深度与预设。

DSH 设置页中的「同砚」可持久调节：审查供应商、模型、路由池（每行一个 `provider/model`；留空不启用默认池）、默认目录、智能工作区、刷新间隔、默认视图（关系/逐任务）、统计栏显示、完成/取消移入历史规则、自动归档开关、临时审查等待分钟数（默认 30）、旧复用等待小时数（只读兼容，已并入临时等待）、后台归档并发 `archiveConcurrency`（默认 1）、历史默认保留天数（0 表示全部保留）。全部设置由服务端校验并持久化，非法、未知字段或错误类型会被拒绝；固定协作只能通过带来源会话校验的 `relationship/action` 修改，不能通过通用设置接口写入。

旧 `maxConcurrent` 只保留历史值和只读展示，不再限制任务派发或归档批次；调度策略固定为 `target-session`。`archiveConcurrency` 只控制后台归档并发，0 表示按候选数量不限 worker，不影响任务队列。归档等待时间为 0 时立即进入候选，但仍要满足全部安全守卫。

新建审查首选由设置中的审查供应商/模型决定，思考深度按 `max` → `xhigh` → `high` → `medium` → `low` → `off` 取模型目录支持的最高可用者。未指定首选模型时，如果路由池非空则取池中第一条当前目录可用且支持上述推理等级的路由；两者都为空时创建会提示先配置，不会猜测默认厂商/模型。自动重跑兜底只使用设置页填写的路由池（每行一个 `provider/model`），代码不内置任何默认名单；路由池留空时不会自动兜底。

真实模型目录确认缺失或不支持 `max`/`xhigh`/`high`/`medium`/`low`/`off` 任一等级的模型不会进入候选，候选耗尽时失败。每个供应商/模型组合连续两次可核实的上游 HTTP 失败才切换到下一个组合，不循环；成功响应清零连续失败，已有工具结果、待处理输入、路由外部变化、未知错误和投递不确定时停止，不重放已完成步骤。网络超时和未知错误保持保守处理；本地测试不冒充真实上游重试证据。

重复投递同一 `requestId` 会返回同一任务，不同载荷冲突；`accessMode`/`writeScopes` 也进入幂等载荷。未确认投递结果时保留待核查状态，不自动重发。

## 并发、权限与执行边界

任务只按 `targetSessionId` 串行：同一目标会话一次只执行一项活动任务；不同目标即使同一仓库、同一目录或声明权限范围重叠也可并行，不按同仓库、协作者身份或全局 `maxConcurrent` 排队。队列位置按目标会话计算。

`collab_delegate` 默认 `read`；写入任务必须显式提供 `accessMode: "write"` 和非空的仓库相对 `writeScopes`。绝对路径、`..`、`.git`、共享配置/锁文件以及越出 `repoPath` 的路径会被拒绝。活动任务的执行由挂载在目标 Agent 作用域上的 Host 工具守卫检查：`read`/`read_image` 限制在允许仓库路径内，`grep`/`glob`（含 `ops_grep`/`ops_glob`）解析 `path` 后仅允许 `repoPath` 内且非 `.git`，`write`/`edit` 必须处于当前写入范围并经过 Host 实际解析路径校验；`collab_status`、`collab_progress`、`collab_finish`、`working_directory`、`todo_write` 等必要工具保留。**只读任务**允许运行脚本/实测：放行 `bash`/`pwsh`/`shell`/`ops_bash`/`ops_shell`/`run_code` 以及只读发现工具；但 shell/PTC 由宿主的权限与文件策略约束，本插件的守卫不会逐条命令拦截写入，审查者必须自行保证不修改仓库业务文件、只做只读验证并控制输出规模；`write`/`edit` 直接写工具、写任务中的 shell 与未知工具仍被拒绝。`ops_discover_tools`、`ops_inspect_local_file` 等只读工具按只读任务放行。写入期间对实际同一解析路径持有单操作 lease，不同路径可并行；旧已准备调用会在 `tools/execute` 重新核对任务与路径，任务结束或失败后不再继承旧授权。没有活动任务时恢复宿主原本权限，不永久封锁已完成审查对话；`delivery-unknown` 仍保持该目标的写入授权，存储状态未知时保守拒绝。未在真实宿主中验证的部分（如任意进程、额外 writable roots、符号链接逃逸）不宣称已隔离。

## 自动归档与恢复

自动归档只触及能证明由同砚新建的审查会话，不归档来源会话、手选/外部已有目标、与其他真实用户或未知来源参与的会话、固定协作关系中的目标，也不归档活动、排队、待核实、回传异常或未消费结果的任务。每个候选在创建审查会话前建立按会话的事件来源账本，等待官方 `observeEvent` 的 `ready` 后再创建，只读取事件信封的 type/seq/time/source.kind/id，不读取消息正文、工具正文或 reasoning；序号缺口、断流、未知来源、缺少消息 ID、服务重启后无连续证明等均 fail-closed。安全前缀只持久化 sessionId 与 lastSeq（不保存消息正文）；重启仅在官方 `sequenced` 投影的 `asOfSeq` 精确衔接且 `lastPromptAt:null` 时才重建 ready 观察者，否则保持拒绝。插件自己发送的任务与通知标为 `agent-message`，官方注入来源（如 `runtime-context`、`agent-instructions`、`skill-catalog`、`plugin:dsh-todo-board`、`time-feeling`）可连续通过，真实 `user` 或未知来源会阻止归档。

候选需同时满足：来源账本连续、插件创建来源可证、目标依据官方 summary 为未运行状态（`running=false` 且 `agentAvailable` 为明确布尔，冷/未驻留会话也作为候选；最终由官方 `archiveSession` 的 activity waterfall 拒绝 jobs/subagents/schedules 等活动）、未归档且未固定、相关任务为同砚审查且只有来源/审查者两个参与者、已完成任务结果通知已 `consumed` 且有可信终态时间（取消任务需为无通知待核实）。人类来源除 `user` 外还包含 `user-approval`、`user-question-reply`、`retry`。临时审查默认完成后按统一的 `temporaryArchiveMinutes` 等待（不再因复用额外等 24 小时）；设置可调，0 表示立即候选但仍要通过全部守卫。真正归档只调用官方 `workspace.archiveSession({sessionId})`，不传 `stopActivity`，由宿主活动检查拒绝 jobs/subagents/schedules 等活动；归档后复核，若期间出现新任务或真人信号会尝试按官方方法恢复并记录错误。宿主没有跨全部活动提供者的统一原子 CAS，本插件只保证自身同目标 lease 与可核实回执，不宣称全局原子。恢复只针对已归档且来源可证的同砚审查会话；历史保留策略不删除任务、报告或上下文。

## 模型可用的工具

- `collab_review` 新建固定 `dsh-stack` 的独立只读审查会话，默认沿用来源工作区；也可先查 `collab_status` 决定复用旧审查或用 `collab_delegate`。
- `collab_delegate` 把任务交给指定主会话；默认只读，写入任务显式提供 `accessMode` 与 `writeScopes`；`requestId` 保持请求幂等。
- `collab_progress` 记录实际发现、修改文件和检查结果；`collab_finish` 提交摘要、改动文件和未决问题；结果自动回传来源并尝试唤醒。
- `collab_status` 查看参与任务、按目标计算的队列位置、结果和投递错误。
- `collab_cancel` 取消尚未投递的排队任务；`collab_recover` 仅在人工确认安全后重试或放弃 `delivery-unknown` 任务。
- 被委派的审查者按来源已授权的范围直接执行，自行决定检查步骤，可记录内部 todo，但不创建/派发跨会话 TODO，不递归委派；缺少决定性信息时用 `collab_progress` 的 blocked 并在 `collab_finish` 的 openIssues 中交回。插件通过官方 SystemPrompt 注入该策略，策略文本本身不替代模型行为或真实往返证据。

## 本地验证

```powershell
npm test
node test/host-rpc-acceptance.mjs 'D:\DeepSeek Harness\resources\app\dsh'
node test/ui-acceptance.mjs
node test/host-archive-adapter.test.mjs
node --test test/write-safety.test.mjs
npm pack --dry-run --json
```

本轮实测：`npm test` 458/458（0 失败/跳过；含工作区策略按名称选择与全局设置提示、重启后续跑证据校验/上限/目标保护、工作区策略解析/预算/设置/UI、blocked/stop/dispose 终态闭环、预算硬护栏、再委派保真与 roleTag、清理预览、回传前自动续跑、旧异常清理保护、四档热情度与工作区相关回归），`node test/ui-acceptance.mjs` 146/146（DSH 0.3.0-rc.5 实际前端资产与 React 19.3.1 动态分块，0 未捕获异常），0.3 参考宿主 RPC 合同通过，`npm run version:check` 通过；`npm pack --dry-run` 26 个条目（version 1.7.3，含运行时文件、package.json、version.js、CHANGELOG.md、README.md）。Host HTTP 合同使用真实安装 Cordis、Connection 和工具事件，但部分 controller/workspace 为隔离夹具，不等同于生产宿主。隔离 UI 不连接用户认证标签页、不读取聊天或凭据。

当前本地发布版本 `v1.7.3` 已完成本地全量验收、UI 验收与打包清单检查；版本/CHANGELOG/README 已同步，生命周期路线图/ADR 保留在源码仓库 `docs/`，对应提交历史保留不重写。发布包包含 26 个条目（入口、version.js、客户端、样式、SVG、补丁、说明、更新日志和运行模块，以及 package.json）；测试、验收截图、诊断脚本、任务日志和内部规划文档不在包内。本次 `v1.7.3` 发布随 `main` 与对应 tag 推送；当前运行 DSH profile 尚未重载/重启；本机 profile 为 link 到本仓库，重载同砚或重启 DSH 后生效。
