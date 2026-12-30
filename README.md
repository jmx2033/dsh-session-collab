# 同砚 · DSH 跨对话协作（v1.8.0）

同砚把开发会话、审查会话、任务过程、修改和结果放在同一视图。每项委派都有持久任务编号；排队、投递、进度、完成和回传分别记录。

当前版本：**v1.8.0（本地待审核，尚未发布）**（见 `package.json` 与 [CHANGELOG.md](./CHANGELOG.md)）。

## 当前状态

- 最新版本：v1.8.0（Peer Chat 同级对话消息 MVP + 实时工作流示意图 + B1 事件归属加固）
- 测试：带宿主 env `npm test` 513/513（0 fail/0 skip）；默认 env `write-safety` 26 skip/0 fail；隔离 UI 验收 191/191（DSH 0.3.0-rc.5 / React 19.3.1）
- 定位：跨对话协助 + 一个对话统领管理多个角色化对话；已具备任务账本、停止/终态、预算硬护栏、按工作区策略、重启后续跑、再委派保真、历史清理预览。
- 详细变更只保留在 [CHANGELOG.md](./CHANGELOG.md)，本页不再堆叠历史版本说明。

## Peer Chat 与工作流图（1.8.0）

- **Peer Chat**：同砚面板新增「对话」视图，是同级对话消息通道（无上下级/审查关系、不占任务账本、不产生 `task.*` 事件）。使用独立 `chats.json`；1:1 线程、显式回复、同 workspace、仅 live 目标、归档目标拒绝、不自动恢复/不自动创建会话；带 hop/限流/未回复/容量上限、幂等指纹、目录锁与 lease 恢复。
- **模型工具**：`peer_chat_send`、`peer_chat_read`、`peer_chat_threads`；线程删除仅通过 RPC + UI 人工确认，不向模型暴露删除工具。
- **实时工作流示意图**：任务详情/Inspector 顶部显示来源会话 → 关系束 → 目标会话 + 最近组，复用现有 snapshot 数据，不新增轮询/RPC；节点上限 11，当前组/当前任务始终保留；区分生命周期状态、最近上报 phase、回传/通知状态与 autonomyBudget。

## 宿主适配

- 当前宿主：DSH 0.3.0-rc.5（Cordis 4.2.1）；插件 ESM 加载、fetch RPC、任务读取、通知消费、工作区策略与设置页已验收。
- 旧宿主兼容路径保留；发布验收以当前宿主为准。
- 隔离 UI 使用样本 RPC；真实生产 Host 端到端验收仍是后续门禁工作。

角色能力：`collab_spawn` 支持 `review` / `develop` / `research` / `verify` / `docs` 内置角色与启用的 `custom.<slug>` 自定义角色。默认权限：`spawnPermissionPreset` 默认 `danger-full-access`（可在设置页切换 `workspace-write`），仅作用于同砚发起的协作角色会话；内置角色默认 read/write 可在“角色管理”分别调整（`roleDefaultAccessModes`），自定义角色由“角色管理”维护（严格 schema、软删除保留历史且不复用 ID、建议范围仅 UI 预填、`modelRoute` 仅作用于新 spawn 会话）。`collab_delegate` 可选 `roleTag` 只作展示/审计；角色默认不替代任务显式权限，`write` 始终要求显式绝对 `repoPath` 与合法相对 `writeScopes`；legacy `collab_review`/`review/create` 旧行为保留。架构决策见源码仓库 `docs/adr/0001-collab-roles-v1.3.md` 与 `docs/adr/0002-collab-bridge-v1.5.md`（生命周期文档只随源码仓库保留，不随运行包发布）。

失败/中断只读委派会自动重排续跑（写任务与无来源归档目标保持保守）；旧记录缺 `accessMode` 按只读处理，fallback-only 旧审查元数据按通用只读派发恢复。自动重跑兜底只使用用户在设置页“路由池”选择的 `provider/model`；代码不内置任何厂商/模型默认名单，路由池留空时不会自动兜底。旧任务的 fallback 路由在派发前按当前目录和当前设置刷新。归档等待统一按 `temporaryArchiveMinutes`（默认5分钟已由当前设置采用，旧 `reusedArchiveHours` 只读忽略），审查会话自动命名为“审查：<源会话标题>”并已回填旧记录，新开审查会自动立即归档同来源旧审查对话。发布说明与能力边界见本文件及 [CHANGELOG.md](./CHANGELOG.md)。

## 入口与视图

在任意对话顶部打开「同砚」，默认按协作关系（来源 → 审查者）归组，同一关系的多次任务合并为一张卡片，显示来源、审查者、当前任务、已完成次数和最近状态；可切换「逐任务」视角查看单条任务。当前对话只影响第一次选中项，全部工作区中的协作仍可浏览和筛选。「当前会话」筛选没有任务时仍保留筛选栏，可直接切回「所有会话」，无需刷新。

顶部统计栏展示进行中、排队、需要处理（异常、待核实、回传未安全确认）与今日已完成数量，并提供固定协作和历史档案入口。完成或取消的任务默认移入历史档案，不再占据当前视图；等待处理、异常、待核实或回传未完成的任务始终保留在当前区，不能被历史筛选隐藏。历史可搜索、查看报告和再次委派；历史保留策略只影响默认展示，不删除任务、上下文、报告或事件。

左侧条目按标题、参与关系、状态和时间分行展示并保持可读间距；长列表在栏内滚动，移动端按钮可横排。主题保留墨蓝书房、宣纸青墨、烟青磨砂三种并记住选择。

## 审查、任务与设置

发起审查时，从全部工作区选择被审对话和已有审查对话（或自动新建）；目录显示标题、路径、忙闲和不可用原因，服务端会再次核对所选目标状态。当前页面只影响初始优先项，不改变用户选择。来源可以属于与代码目录不同的工作区。

「被审代码目录」默认取来源对话当前执行目录，填写相对/绝对代码路径可覆盖它；「对话所属工作区」以官方 `workspaceRegistry.sessionIds` 登记为准。代码 `repoPath`、执行工作目录 `cwd` 与会话工作区归属分开保存。自动新建的审查会话固定挂载 `dsh-stack`，沿用来源实际工作区归属，保留来源未归属语义；源码目录需要时由审查者通过 `working_directory` 切换。预设或模型无法核实则失败，不退回默认模式。手选已有审查目标时沿用目标自身的归属、模型、深度与预设。

DSH 设置页中的「同砚」可持久调节：审查供应商、模型、路由池（从宿主目录下拉选择 provider/model，或展开高级手工编辑；留空不启用默认池）、默认目录、智能工作区、刷新间隔、默认视图（关系/逐任务）、统计栏显示、完成/取消移入历史规则、自动归档开关、临时审查等待分钟数（默认 30）、旧复用等待小时数（只读兼容，已并入临时等待）、后台归档并发 `archiveConcurrency`（默认 1）、历史默认保留天数（0 表示全部保留）。全部设置由服务端校验并持久化，非法、未知字段或错误类型会被拒绝；固定协作只能通过带来源会话校验的 `relationship/action` 修改，不能通过通用设置接口写入。

旧 `maxConcurrent` 只保留历史值和只读展示，不再限制任务派发或归档批次；调度策略固定为 `target-session`。`archiveConcurrency` 只控制后台归档并发，0 表示按候选数量不限 worker，不影响任务队列。归档等待时间为 0 时立即进入候选，但仍要满足全部安全守卫。

新建审查首选由设置中的审查供应商/模型决定，思考深度按 `max` → `xhigh` → `high` → `medium` → `low` → `off` 取模型目录支持的最高可用者。未指定首选模型时，如果路由池非空则取池中第一条当前目录可用且支持上述推理等级的路由；两者都为空时创建会提示先配置，不会猜测默认厂商/模型。自动重跑兜底只使用设置页路由池（从目录选择或高级手工填写），代码不内置任何默认名单；路由池留空时不会自动兜底。

真实模型目录确认缺失或不支持 `max`/`xhigh`/`high`/`medium`/`low`/`off` 任一等级的模型不会进入候选，候选耗尽时失败。每个供应商/模型组合连续两次可核实的上游 HTTP 失败才切换到下一个组合，不循环；成功响应清零连续失败，已有工具结果、待处理输入、路由外部变化、未知错误和投递不确定时停止，不重放已完成步骤。网络超时和未知错误保持保守处理；本地测试不冒充真实上游重试证据。

重复投递同一 `requestId` 会返回同一任务，不同载荷冲突；`accessMode`/`writeScopes` 也进入幂等载荷。未确认投递结果时保留待核查状态，不自动重发。

## 并发、权限与执行边界

任务只按 `targetSessionId` 串行：同一目标会话一次只执行一项活动任务；不同目标即使同一仓库、同一目录或声明权限范围重叠也可并行，不按同仓库、协作者身份或全局 `maxConcurrent` 排队。队列位置按目标会话计算。

`collab_delegate` 默认 `read`；写入任务必须显式提供 `accessMode: "write"` 和非空的仓库相对 `writeScopes`。绝对路径、`..`、`.git`、共享配置/锁文件以及越出 `repoPath` 的路径会被拒绝。活动任务的执行由挂载在目标 Agent 作用域上的 Host 工具守卫检查：`read`/`read_image` 限制在允许仓库路径内，`grep`/`glob`（含 `ops_grep`/`ops_glob`）解析 `path` 后仅允许 `repoPath` 内且非 `.git`，`write`/`edit` 必须处于当前写入范围并经过 Host 实际解析路径校验；`collab_status`、`collab_progress`、`collab_finish`、`working_directory`、`todo_write` 等必要工具保留。**只读任务**允许运行脚本/实测：放行 `bash`/`pwsh`/`shell`/`ops_bash`/`ops_shell`/`run_code` 以及只读发现工具；但 shell/PTC 由宿主的权限与文件策略约束，本插件的守卫不会逐条命令拦截写入，审查者必须自行保证不修改仓库业务文件、只做只读验证并控制输出规模；`write`/`edit` 直接写工具、写任务中的 shell 与未知工具仍被拒绝。`ops_discover_tools`、`ops_inspect_local_file` 等只读工具按只读任务放行。写入期间对实际同一解析路径持有单操作 lease，不同路径可并行；旧已准备调用会在 `tools/execute` 重新核对任务与路径，任务结束或失败后不再继承旧授权。没有活动任务时恢复宿主原本权限，不永久封锁已完成审查对话；`delivery-unknown` 仍保持该目标的写入授权，存储状态未知时保守拒绝。未在真实宿主中验证的部分（如任意进程、额外 writable roots、符号链接逃逸）不宣称已隔离。

## 自动归档与恢复

自动归档只触及能证明由同砚新建的审查会话，不归档来源会话、手选/外部已有目标、与其他真实用户或未知来源参与的会话、固定协作关系中的目标，也不归档活动、排队、待核实、回传异常或未消费结果的任务。每个候选在创建审查会话前建立按会话的事件来源账本，等待官方 `observeEvent` 的 `ready` 后再创建，只读取事件信封的 type/seq/time/source.kind/id，不读取消息正文、工具正文或 reasoning；序号缺口、断流、未知来源、缺少消息 ID、服务重启后无连续证明等均 fail-closed。安全前缀只持久化 sessionId 与 lastSeq（不保存消息正文）；重启仅在官方 `sequenced` 投影的 `asOfSeq` 精确衔接且 `lastPromptAt:null` 时才重建 ready 观察者，否则保持拒绝。插件自己发送的任务与通知标为 `agent-message`，官方注入来源（如 `runtime-context`、`agent-instructions`、`skill-catalog`、`plugin:dsh-todo-board`、`time-feeling`）可连续通过，真实 `user` 或未知来源会阻止归档。

候选需同时满足：来源账本连续、插件创建来源可证、目标依据官方 summary 为未运行状态（`running=false` 且 `agentAvailable` 为明确布尔，冷/未驻留会话也作为候选；最终由官方 `archiveSession` 的 activity waterfall 拒绝 jobs/subagents/schedules 等活动）、未归档且未固定、相关任务为同砚审查且只有来源/审查者两个参与者、已完成任务结果通知已 `consumed` 且有可信终态时间（取消任务需为无通知待核实）。人类来源除 `user` 外还包含 `user-approval`、`user-question-reply`、`retry`。临时审查默认完成后按统一的 `temporaryArchiveMinutes` 等待（不再因复用额外等 24 小时）；设置可调，0 表示立即候选但仍要通过全部守卫。真正归档只调用官方 `workspace.archiveSession({sessionId})`，不传 `stopActivity`，由宿主活动检查拒绝 jobs/subagents/schedules 等活动；归档后复核，若期间出现新任务或真人信号会尝试按官方方法恢复并记录错误。宿主没有跨全部活动提供者的统一原子 CAS，本插件只保证自身同目标 lease 与可核实回执，不宣称全局原子。恢复只针对已归档且来源可证的同砚审查会话；历史保留策略不删除任务、报告或上下文。

## 模型可用的工具

- `peer_chat_send` / `peer_chat_read` / `peer_chat_threads`：同级对话消息（1.8.0）；与任务账本隔离，显式回复，不自动捕获目标最终回复。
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

本轮实测：带宿主 env `npm test` 513/513（0 失败/跳过；含 Peer Chat 存储锁/幂等/schema、B1 事件归属、WorkflowGraph 当前组/当前任务、协议冲突不阻止回传、人类追问不偷任务指针、自动收尾兜底、只读会话回传工具、sessionApi/roleSessions 实际能力字段兼容等回归），默认 env `write-safety.test.mjs` 26 skip/0 fail（显式环境 skip 并写明原因）；`node test/ui-acceptance.mjs` 191/191（DSH 0.3.0-rc.5 实际前端资产与 React 19.3.1 动态分块，0 未捕获异常）；0.3 参考宿主 RPC 合同通过。Host HTTP 合同使用真实安装 Cordis、Connection 和工具事件，但部分 controller/workspace 为隔离夹具，不等同于生产宿主。隔离 UI 不连接用户认证标签页、不读取聊天或凭据。

当前本地版本 `v1.8.0` 已完成本地全量验收、UI 验收与打包清单检查，**尚未 commit / tag / push，等待用户实际使用审核**。真实宿主 7 项 smoke（面板开合、对话切换、busy/idle 真实发送、归档目标拒绝、任务进行中插入 chat 后仍自动收尾、重启 unknown 不重发、三主题 390px）仍需人工执行并记录。生命周期路线图/ADR 保留在源码仓库 `docs/`，对应提交历史保留不重写。本机 profile 为 link 到本仓库，重载同砚或重启 DSH 后生效。
