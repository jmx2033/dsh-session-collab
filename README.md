# 同砚 · DSH 跨对话协作

同砚用于一个总控对话统领多个**独立主会话**，也支持跨对话协助：委派、进度、回传、恢复和审计都有持久任务账本，受工作区策略与治理约束。

- **与 DSH 原生 subagent 的边界**：原生子代理适合当前会话内临时、短命、轻量并行；同砚不替代 subagent，而是管理跨独立主会话的长期协作与任务账本。
- **1.8.0 Peer Chat**：同级对话消息通道，无上下级/审查关系，不占用任务账本；与同砚委派/审查是两件事。
- **权限边界（1.8.1 A+C）**：`sessionDefaults + roleOverrides` 管独立会话的权限预设与子代理开关；`roleDefaultAccessModes + 任务显式 accessMode/writeScopes` 管单次任务授权。两者互不覆盖；改设置只影响未来新会话，已创建会话按创建时固化值运行。
- **设置入口**：顶部醒目「设置」/状态条进入 4 分组设置页，摘要卡直达；角色覆盖只写差异，旧权限字段只读迁移兼容、不再生效。
- **适用宿主**：DSH 0.3.0-rc.5（Cordis 4.2.1）。隔离 UI 使用样本 RPC，真实宿主 smoke 由人工记录；1.8.0+ 先实际使用审核再发布。详细变更见 [CHANGELOG.md](./CHANGELOG.md)。

## 当前发布

- 当前：**v1.12.3**（修复自动归档 ledger 被 observer 临时失败清空：持久化 provenance 只增不减、`source-ledger-unavailable` 有界重试并清理未确认记录；**v1.12.2**（显式 `collab_progress`/`collab_finish` 不再被手动切模型/路由后的新 turn 拒绝；内置角色「模型路由」表单直接嵌在对应角色卡片下方；**v1.12.1** 修复事件日志迁移对历史裁剪跳号的兼容：旧内嵌/文件事件日志只要求 seq 严格递增、已提交前缀以 seq === eventSequence 收尾；**v1.12.0** 架构收敛第 4 期：`taskEvents` 独立 append-only 文件 `task-events.jsonl`——tasks.json 不再存事件数组只留 `eventSequence` 提交点、追加事件→原子写 tasks.json→成功才推进内存/lastEventSeq、写失败截断回滚、崩溃尾巴 init 修剪、faulted 拒绝写直到重启；`snapshotRead` 用 `lastEventSeqByTask` 索引不再扫描全量事件；`snapshot` 新增 opt-in `cursor:true` 才返回六游标字段，`stats` 保持默认，旧客户端带增量字段但不带 cursor 软降级为普通全量页，新客户端遇旧严格服务端回退旧形状并记 legacy）；基线 v1.11.0（软删除替代 trash 快照 + sessionApi v2）、v1.10.0（`authorization.js` 单一授权投影）、v1.9.0（状态单一事实源与模块开关）、v1.8.4。
- 验证：带宿主 env `npm test` 644/644（0 fail / 0 skip）；隔离 UI 验收 254/254（React 19.3.1）；host-rpc 验收通过；`snapshot-benchmark` 1200 任务全部门槛通过（见「增量快照与工作流图（1.8.3）」与「本地验证」）。
- **两套 replay 游标**：HTTP RPC `task/public-events`（旧别名 `task/events/replay`）按单个任务的公开事件数组下标分页，`latestSeq`/`nextCursor` 是数组下标，不是全局 seq；经纬等外部编排仍使用 `sessionCollab.sessionApi.taskEvents.replay` 的全局连续 seq，两者不可混用。
- 详细变更只保留在 [CHANGELOG.md](./CHANGELOG.md)，本页不再堆叠历史版本说明；维护者注意事项（体感优先、真实数据副本迁移验证、手动操作不锁死协作等硬规则）见 [DEVELOPMENT_NOTES.md](./DEVELOPMENT_NOTES.md)。

## Peer Chat 与工作流图（1.8.0）

- **Peer Chat**：同砚面板新增「对话」视图，是同级对话消息通道（无上下级/审查关系、不占任务账本、不产生 `task.*` 事件）。使用独立 `chats.json`；1:1 线程、显式回复；同 DSH 实例的主会话可跨 cwd 互通，目标离线时通过宿主唤醒后投递，cwd 不继承为目标执行目录，peer chat 不是任务授权、不用于跨目录委托修改；归档/role session/subagent 拒绝；带 hop/限流/未回复/容量上限、幂等指纹、目录锁与 lease 恢复。唤醒成功后若 `followup` 抛错，消息保留为 `failed` 且不自动重发；同 `requestId` 重试返回原失败消息，人工重发需用新 `requestId`（因 followup 可能在入队后抛错，可能重复投递）。
- **模型工具**：`peer_chat_send`、`peer_chat_read`、`peer_chat_threads`；线程删除仅通过 RPC + UI 人工确认，不向模型暴露删除工具。
- **实时工作流示意图**：任务详情/Inspector 顶部显示来源会话 → 关系束 → 目标会话 + 最近组，复用现有 snapshot 数据，不新增轮询/RPC；节点上限 11，当前组/当前任务始终保留；区分生命周期状态、最近上报 phase、回传/通知状态与 autonomyBudget。

## 宿主适配

- 当前宿主：DSH 0.3.0-rc.5（Cordis 4.2.1）；插件 ESM 加载、fetch RPC、任务读取、通知消费、工作区策略与设置页已验收。
- 旧宿主兼容路径保留；发布验收以当前宿主为准。
- 隔离 UI 使用样本 RPC；真实宿主 smoke 由人工记录；1.8.0+ 先实际使用审核再发布，不写成“已完成生产验收”。

角色能力：`collab_spawn` 支持 `review` / `develop` / `research` / `verify` / `docs` 内置角色与启用的 `custom.<slug>` 自定义角色。权限分两层，互不覆盖：

- **会话运行时（1.8.1 A+C）**：`sessionDefaults`（`permissionPreset` + `subagents`）决定未来新建独立会话的权限预设与子代理开关；`roleOverrides[roleId]` 仅对内置角色、仅这两个字段写差异，留空继承全局。修改设置只影响未来新会话，已创建会话按创建时固化的 `sessionRuntime` 运行；`review.create` 与 `spawn(review)` 解析一致。
- **任务授权**：`roleDefaultAccessModes` 只管角色默认的 `read`/`write`；单次任务仍以显式 `accessMode`/`writeScopes` 为准，`write` 始终要求显式绝对 `repoPath` 与合法相对 `writeScopes`。`roleModelRoutes` 仍是内置角色模型路由的唯一入口，本版不双写。
- **旧权限字段**：`reviewFullAccess` / `reviewSubagents` / `spawnPermissionPreset` 只读迁移兼容（一次性迁移到 `schemaVersion=2`：`spawnPermissionPreset` 优先于 `reviewFullAccess`，`reviewSubagents` → `sessionDefaults.subagents`），不再作为新会话生效来源，保存旧字段会被拒绝。

`collab_delegate` 可选 `roleTag` 只作展示/审计；自定义角色由“角色管理”维护（严格 schema、软删除保留历史且不复用 ID、建议范围仅 UI 预填、`modelRoute` 仅作用于新 spawn 会话）。legacy `collab_review`/`review/create` 旧行为保留。架构决策见源码仓库 `docs/adr/0001-collab-roles-v1.3.md` 与 `docs/adr/0002-collab-bridge-v1.5.md`（生命周期文档只随源码仓库保留，不随运行包发布）。

失败/中断只读委派会自动重排续跑（写任务与无来源归档目标保持保守）；旧记录缺 `accessMode` 按只读处理，fallback-only 旧审查元数据按通用只读派发恢复。自动重跑兜底只使用用户在设置页“路由池”选择的 `provider/model`；代码不内置任何厂商/模型默认名单，路由池留空时不会自动兜底。旧任务的 fallback 路由在派发前按当前目录和当前设置刷新。归档等待统一按 `temporaryArchiveMinutes`（默认5分钟已由当前设置采用，旧 `reusedArchiveHours` 只读忽略），审查会话自动命名为“审查：<源会话标题>”并已回填旧记录，新开审查会自动立即归档同来源旧审查对话。发布说明与能力边界见本文件及 [CHANGELOG.md](./CHANGELOG.md)。

## 入口与视图

在任意对话顶部打开「同砚」，默认按协作关系（来源 → 审查者）归组，同一关系的多次任务合并为一张卡片，显示来源、审查者、当前任务、已完成次数和最近状态；可切换「逐任务」视角查看单条任务。当前对话只影响第一次选中项，全部工作区中的协作仍可浏览和筛选。「当前会话」筛选没有任务时仍保留筛选栏，可直接切回「所有会话」，无需刷新。

顶部统计栏展示进行中、排队、需要处理（异常、待核实、回传未安全确认）与今日已完成数量，并提供固定协作和历史档案入口。完成或取消的任务默认移入历史档案，不再占据当前视图；等待处理、异常、待核实或回传未完成的任务始终保留在当前区，不能被历史筛选隐藏。历史可搜索、查看报告和再次委派；历史保留策略只影响默认展示，不删除任务、上下文、报告或事件。

顶部提供轻量状态条与显眼的「设置」入口，角色管理收进设置页；「对话」视图的 Peer Chat 是同级对话消息通道，无上下级/审查关系、不占用任务账本、不改变任务状态。

左侧条目按标题、参与关系、状态和时间分行展示并保持可读间距；长列表在栏内滚动，移动端按钮可横排。主题保留墨蓝书房、宣纸青墨、烟青磨砂三种并记住选择。

## 审查、任务与设置

发起审查时，从全部工作区选择被审对话和已有审查对话（或自动新建）；目录显示标题、路径、忙闲和不可用原因，服务端会再次核对所选目标状态。当前页面只影响初始优先项，不改变用户选择。来源可以属于与代码目录不同的工作区。

「被审代码目录」默认取来源对话当前执行目录，填写相对/绝对代码路径可覆盖它；「对话所属工作区」以官方 `workspaceRegistry.sessionIds` 登记为准。代码 `repoPath`、执行工作目录 `cwd` 与会话工作区归属分开保存。自动新建的审查会话固定挂载 `dsh-stack`，沿用来源实际工作区归属，保留来源未归属语义；源码目录需要时由审查者通过 `working_directory` 切换。预设或模型无法核实则失败，不退回默认模式。手选已有审查目标时沿用目标自身的归属、模型、深度与预设。

DSH 设置页中的「同砚」可持久调节：审查供应商、模型、路由池（从宿主目录下拉选择 provider/model，或展开高级手工编辑；留空不启用默认池）、默认目录、智能工作区、刷新间隔、默认视图（关系/逐任务）、统计栏显示、完成/取消移入历史规则、自动归档开关、临时审查等待分钟数（默认 30）、旧复用等待小时数（只读兼容，已并入临时等待）、后台归档并发 `archiveConcurrency`（默认 1）、历史默认保留天数（0 表示全部保留）。全部设置由服务端校验并持久化，非法、未知字段或错误类型会被拒绝；固定协作只能通过带来源会话校验的 `relationship/action` 修改，不能通过通用设置接口写入。

设置页（1.8.1）分为 4 个分组：会话与角色（`sessionDefaults` 新会话默认运行时、`roleOverrides` 仅内置角色的差异覆盖、旧权限只读兼容卡与角色管理入口）、协作策略、审查与模型、历史与运行；顶部 4 张概览摘要卡可直达对应分组。旧权限字段 `reviewFullAccess` / `reviewSubagents` / `spawnPermissionPreset` 只读迁移兼容，不再作为新会话生效来源，保存时不会写回。

旧 `maxConcurrent` 只保留历史值和只读展示，不再限制任务派发或归档批次；调度策略固定为 `target-session`。`archiveConcurrency` 只控制后台归档并发，0 表示按候选数量不限 worker，不影响任务队列。归档等待时间为 0 时立即进入候选，但仍要满足全部安全守卫。

新建审查首选由设置中的审查供应商/模型决定，思考深度按 `max` → `xhigh` → `high` → `medium` → `low` → `off` 取模型目录支持的最高可用者。未指定首选模型时，如果路由池非空则取池中第一条当前目录可用且支持上述推理等级的路由；两者都为空时创建会提示先配置，不会猜测默认厂商/模型。自动重跑兜底只使用设置页路由池（从目录选择或高级手工填写），代码不内置任何默认名单；路由池留空时不会自动兜底。

真实模型目录确认缺失或不支持 `max`/`xhigh`/`high`/`medium`/`low`/`off` 任一等级的模型不会进入候选，候选耗尽时失败。每个供应商/模型组合连续两次可核实的上游 HTTP 失败才切换到下一个组合，不循环；成功响应清零连续失败，已有工具结果、待处理输入、路由外部变化、未知错误和投递不确定时停止，不重放已完成步骤。网络超时和未知错误保持保守处理；本地测试不冒充真实上游重试证据。

重复投递同一 `requestId` 会返回同一任务，不同载荷冲突；`accessMode`/`writeScopes` 也进入幂等载荷。未确认投递结果时保留待核查状态，不自动重发。

## 并发、权限与执行边界

任务只按 `targetSessionId` 串行：同一目标会话一次只执行一项活动任务；不同目标即使同一仓库、同一目录或声明权限范围重叠也可并行，不按同仓库、协作者身份或全局 `maxConcurrent` 排队。队列位置按目标会话计算。

`collab_delegate` 默认 `read`；写入任务必须显式提供 `accessMode: "write"` 和非空的仓库相对 `writeScopes`。绝对路径、`..`、`.git`、共享配置/锁文件以及越出 `repoPath` 的路径会被拒绝。活动任务的执行由挂载在目标 Agent 作用域上的 Host 工具守卫检查：`read`/`read_image` 限制在允许仓库路径内，`grep`/`glob`（含 `ops_grep`/`ops_glob`）解析 `path` 后仅允许 `repoPath` 内且非 `.git`，`write`/`edit` 必须处于当前写入范围并经过 Host 实际解析路径校验；`collab_status`、`collab_progress`、`collab_finish`、`working_directory`、`todo_write` 等必要工具保留。**只读任务**允许运行脚本/实测：放行 `bash`/`pwsh`/`shell`/`ops_bash`/`ops_shell`/`run_code` 以及只读发现工具；但 shell/PTC 由宿主的权限与文件策略约束，本插件的守卫不会逐条命令拦截写入，审查者必须自行保证不修改仓库业务文件、只做只读验证并控制输出规模；`write`/`edit` 直接写工具、写任务中的 shell 与未知工具仍被拒绝。`ops_discover_tools`、`ops_inspect_local_file` 等只读工具按只读任务放行。写入期间对实际同一解析路径持有单操作 lease，不同路径可并行；旧已准备调用会在 `tools/execute` 重新核对任务与路径，任务结束或失败后不再继承旧授权。没有活动任务时恢复宿主原本权限，不永久封锁已完成审查对话；`delivery-unknown` 仍保持该目标的写入授权，存储状态未知时保守拒绝。未在真实宿主中验证的部分（如任意进程、额外 writable roots、符号链接逃逸）不宣称已隔离。

会话运行时与任务授权互不覆盖：`sessionDefaults + roleOverrides` 只决定独立会话的权限预设与子代理开关，修改设置只影响未来新会话，已创建会话按创建时固化的 `sessionRuntime` 运行；任务授权仍由 `roleDefaultAccessModes` 与显式 `accessMode`/`writeScopes` 决定，`write` 必须显式 `repoPath + writeScopes`。

## 自动归档与恢复

自动归档只触及能证明由同砚新建的审查会话，不归档来源会话、手选/外部已有目标、与其他真实用户或未知来源参与的会话、固定协作关系中的目标，也不归档活动、排队、待核实、回传异常或未消费结果的任务。每个候选在创建审查会话前建立按会话的事件来源账本，等待官方 `observeEvent` 的 `ready` 后再创建，只读取事件信封的 type/seq/time/source.kind/id，不读取消息正文、工具正文或 reasoning；序号缺口、断流、未知来源、缺少消息 ID、服务重启后无连续证明等均 fail-closed。安全前缀只持久化 sessionId 与 lastSeq（不保存消息正文）；重启仅在官方 `sequenced` 投影的 `asOfSeq` 精确衔接且 `lastPromptAt:null` 时才重建 ready 观察者，否则保持拒绝。插件自己发送的任务与通知标为 `agent-message`，官方注入来源（如 `runtime-context`、`agent-instructions`、`skill-catalog`、`plugin:dsh-todo-board`、`time-feeling`）可连续通过，真实 `user` 或未知来源会阻止归档。

候选需同时满足：来源账本连续、插件创建来源可证、目标依据官方 summary 为未运行状态（`running=false` 且 `agentAvailable` 为明确布尔，冷/未驻留会话也作为候选；最终由官方 `archiveSession` 的 activity waterfall 拒绝 jobs/subagents/schedules 等活动）、未归档且未固定、相关任务为同砚审查且只有来源/审查者两个参与者、已完成任务结果通知已 `consumed` 且有可信终态时间（取消任务需为无通知待核实）。人类来源除 `user` 外还包含 `user-approval`、`user-question-reply`、`retry`。临时审查默认完成后按统一的 `temporaryArchiveMinutes` 等待（不再因复用额外等 24 小时）；设置可调，0 表示立即候选但仍要通过全部守卫。真正归档只调用官方 `workspace.archiveSession({sessionId})`，不传 `stopActivity`，由宿主活动检查拒绝 jobs/subagents/schedules 等活动；归档后复核，若期间出现新任务或真人信号会尝试按官方方法恢复并记录错误。宿主没有跨全部活动提供者的统一原子 CAS，本插件只保证自身同目标 lease 与可核实回执，不宣称全局原子。恢复只针对已归档且来源可证的同砚审查会话；历史保留策略不删除任务、报告或上下文。

## 历史档案清理（1.8.2）

历史档案页里的「清理历史档案」与「清理旧异常记录」（`task/cleanup-stale`）是两个独立入口：后者只清理超过 24 小时、无待处理回执的 `failed`/`delivery-unknown` 记录；前者清理已经结束的历史任务行。两者都不删除会话上下文、报告文件或任务事件日志。

- **清理范围（服务端校验）**：`{kind:'all'}` 全部历史；`{kind:'older-than',days:N}` 早于 N 天（以服务端时钟与任务最近更新时间/完成/取消/创建时间判断）；`{kind:'statuses',statuses:[...]}` 按状态列表（`completed`/`cancelled`/`stopped`/`failed`/`delivery-unknown`，其中 `delivery-unknown` 永不进入档案清理候选，仍只走 `cleanup-stale` 的 24 小时判据）。UI 与 RPC 使用同一份范围对象。
- **候选白名单（fail closed）**：状态为 `completed`/`cancelled`/`stopped`/`failed` 且 `notificationStatus === 'consumed'`（仅 `completed`/`cancelled`/`stopped` 允许 `'none'`）。缺失或未知的通知状态一律跳过；`queued`/`dispatching`/`dispatched`/`delivery-unknown` 与 `stopRequestedAt` 未终结的任务永不候选。晚到结果或通知消费竞态由执行时的原子重检（`updatedAt`/`status`/`notificationStatus`/`stopRequestedAt`）拦截。
- **默认保护（不可放开）**：`pinnedCollaborations` 命中的 `relationshipKey`（`[requesterId, targetSessionId || task.id]`）、`roleTag` 以 `jingwei:` 开头的经纬链接任务、以及所有由 `roleSessions.ensure` 创建的角色会话目标（当前 `sessionId` + `retiredSessions`，不只看 `roleTag`）。预览与执行共用同一份 settings/roleSessions 快照复核；`cleanup-stale` 也按同一判据保护固定协作、经纬链接与角色会话目标。
- **预览与确认**：`task/archive-cleanup` 传 `{dryRun:true, scope}` 返回 `candidateCount`/`candidateIds`/`previewIds`（前 10 个短 ID）/`statusDistribution`/`dateDistribution`/`retainedActiveCount`/`protectedCount`/`skipped`/`expectedCount`，以及服务端保存的一次性限时 `previewToken`、`candidates`（每条 `id`/`expectedUpdatedAt`/`expectedStatus`/`expectedNotificationStatus`/`expectedStopRequestedAt`）和 `protection`（`pins`/`roleSessionIds`）。确认必须回传 `{confirm:true, previewToken, expectedCount, scope}`；服务端按该 token 保存的预览快照执行，在 store 同一串行域内重算候选集合并逐条重检 expected 字段与保护快照，候选集合/数量/字段/保护项任一变化都返回 `conflict` 并要求重新预览（同数量替换同样拒绝，绝不清理未在预览中的任务）。token 一次性、10 分钟过期；未知字段或非法范围返回 `invalid-input`。
- **软删除（v1.11.0 起）**：清理/`cleanup-stale`/`remove()` 不再物理删行或写 `trash.json`，而是给任务行打墓碑三字段 `deletedAt`（ISO）/`deletedBy`（`archive-cleanup`/`stale-cleanup`/`manual`）/`deletedBatchId`（同批共用）；`validateState` 校验三字段同进同退且同批 `deletedAt` 相同。墓碑对普通读写 API 不可见（`list`/`listReadOnly`/`snapshotRead`/`replay liveIds` 排除；`create` 幂等查重忽略墓碑但 id 不可与任何行重复；`update/transition/acknowledgeTask/remove` 对墓碑 no-op）；`buildActiveIndex` 跳过墓碑（不授予授权、不判 invalid）。
- **原子顺序**：在 `TaskStore` 的同一 `#exclusive` 串行域内按预览快照重检 → 脱敏审计备份先写盘（失败即中止、不删任务）→ 一次原子写 tasks.json 给实际通过的候选行打墓碑标记 → 发布投影。写盘失败撤回备份、任务状态不变。任一步失败不消耗 seq、不产生事件。
- **事件与序号不变量**：软删除/恢复/purge 绝不 filter/重排/追加 `taskEvents`，不消耗或修改 `eventSequence`；`remove()` 同步遵守。`taskEvents.replay` 保持 `version`/`events`/`after`/`nextCursor`/`latestSeq`/`hasMore` 不变，可选顶层 `deletedTaskIds`：本次返回事件窗口中涉及、当前非 live（软删除或已 purge）的 taskId 集合（按窗口计算，不引入 generation/epoch，不改旧事件 data）；语义写入 `describeSessionApi().taskEvents.deletedTaskIdsSemantics`。
- **回收站与恢复**：回收站 = 带 `deletedAt` 的墓碑行按 `deletedBatchId` 分组（`listTrash`），保留 7 天（`deletedAt + TRASH_RETENTION_MS`）；同形状视图 `version:1`、`batches[{batchId,deletedAt,retainedUntil,expired,scope:null,backupPath:'',items}]`（`scope/backupPath` 为合成默认值，清理回执仍返回真实 `backupPath`；items 由 `sanitizeBackupRow` 从行重算，仅脱敏字段）。`backups/cleanup-<ts>.ndjson` 每行只含脱敏字段，仅用于审计，不是恢复源。旧 `trash.json` 只是 v1.10 及以前的一次性迁移源（模块开启时 `init` 合并为墓碑并清空，见 CHANGELOG 1.11.0）。
- **恢复**：`task/archive-restore` 传 `{batchId}` 或 `{taskId}`（二选一）。就地把匹配墓碑的 `deletedAt/deletedBy/deletedBatchId` 清掉，不重放事件、不消耗 seq、不改写 `eventSequence`；恢复前校验 `sequence` 为不超过当前 `state.sequence` 的安全正整数且在所有其他行（live+其他墓碑）中唯一（`sequence-out-of-range`/`sequence-conflict`）、`requestFingerprint` 必须存在且自洽、`requestId` 不得与任何 live 行同 `requesterId+requestId`（`request-conflict`）。冲突条目保留墓碑并计入 `conflicts`，其余继续；按 `taskId` 命中已是 live 的行 → `skipped: already-restored`，无匹配 → `not-found`。回执返回 `restored`/`restoredTaskIds`/`skipped`/`conflicts`，恢复成功的任务不再出现在 `deletedTaskIds` 中。
- **物理删行（仅 purge/expire）**：`purgeExpiredTrash`（`{action:'purge-expired', dryRun:true}` 预览，`confirm:true, expectedCount` 执行，数量不一致返回 `conflict`）与 `expireTrash` 只删除已过保留期的墓碑行；成功写盘推进 `mutationRevision+snapshotGeneration+baseSeq` 并发布投影，只动墓碑、不写 `taskEvents`、不动 `eventSequence`。`{action:'trash-list'}` 读取脱敏回收站清单；UI 第一次点击只进入确认态并显示确认提示，第二次点击才发请求。启动后一次性 unref 惰性扫描清理过期墓碑；无常驻定时器。
- **UI**：历史档案页提供独立的「清理历史档案」入口 → 范围面板（全部历史 / 早于 N 天 / 按状态列表）→ 预览（确切数量、状态分布、日期分布 `dateDistribution`、受保护/跳过原因）→ 确切数量确认按钮（回传 `previewToken`；`conflict` 后清除预览要求重新预览）→ 结果（已清理/保留/备份路径/撤销本次清理）→ 回收站清单（脱敏字段 + 逐条恢复 + 仅清空已过期，清空需二次确认）。受保护范围在 UI 明示，不提供放开勾选；390px 布局与三主题可用，focus-visible 沿用全局样式。

## 增量快照与工作流图（1.8.3）

- **snapshot cursor opt-in（v1.12.0 起）**：`snapshot` 新增可选布尔 payload 字段 `cursor`（白名单严格、只接受 boolean，非布尔 `invalid-input`）。只有 `cursor:true` 才启用增量并返回六游标字段 `generation:{store,settings}`、`baseSeq`、`latestSeq`、`mutationRevision`、`resetCursor`、`afterSeq`；不带 `cursor`（或 false）时忽略全部增量字段，返回不带任何游标字段的普通全量分页（100 条/页、400000 字符预算、`stats` 仍默认返回、首屏 `onPartial`）。全量响应 `resetCursor:true` 且 `afterSeq=latestSeq`，客户端据此重建基线。
- **增量 opt-in**：`cursor:true` 且请求同时带 `afterSeq`、`generation`、`baseSeq`、`mutationRevision`（字段白名单严格）。仅当两个 generation 分量与 `baseSeq` 完全匹配、`baseSeq <= afterSeq <= latestSeq` 且有 `controller.projections` 时返回 `resetCursor:false` 的增量：`(lastEventSeq > afterSeq) ∪ (lastMutationRevision > clientMutationRevision)` 的变更任务完整公开投影（内部字段被 `projectTask` 剥离）+ 变更参与者摘要 + 全局权威 stats/settings/autonomyBudget。增量受 100 条/400000 字符预算，截断/投影异常/超时/无 projections/legacy 回退一律 `resetCursor:true` 全量；增量只走 `controller.projections`，不调用 `controller.list()`。软删除/恢复/purge 靠 `generation.store` 变化全量重建（墓碑不进入快照），不补事件。
- **持久游标**：`tasks.json` 的 `mutationRevision`（每次写盘前递增，失败不推进）、`snapshotGeneration`/`baseSeq`（init 恢复、remove、cleanup-stale、archive-cleanup/restore、purge/expire 等结构性重置递增）与任务级 `lastMutationRevision`；`snapshotRead()` 单次 `#exclusive` 原子返回 tasks 浅拷贝（已排除墓碑）+ 游标元数据 + 查 `lastEventSeqByTask` 索引得到的 `lastEventSeq`（不落盘、不扫描全量事件）。`taskEvents` 自 v1.12.0 存在独立 append-only 文件 `task-events.jsonl`（tasks.json 只保留 `eventSequence` 提交点），`replayTaskEvents` 形状零改。`settings.json` 的 `settingsFileGeneration` 随每次原子写盘递增，读路径走 mtime+size 校验的内存快路径。
- **stats 缓存**：键 `(generation.store, generation.settings, mutationRevision, settingsFingerprint, serverDayKey)`，服务端本地日跨 0 点失效；只缓存完整全量 `taskStats`。
- **事件精简**：仅 `completed` 且源事件 > 50 的任务：保留 `completedAt`、`result.summary/changedFiles/openIssues/checks`、最后一条可信 `result/completed` 事件与最近 50 条公开事件，且不再标记 `truncated`；其它任务保留全部公开事件；`thinking/reasoning` 一律排除。完整公开事件用 `task/events/replay`（只读，字段严格 `{taskId, after?, limit?}`，limit 1..500，返回 `version/events/after/taskId/nextCursor/latestSeq/hasMore/generation`）。
- **area opt-in**：`snapshot` 可选 `area:'active'|'history'`（默认 `all`）。`active` 用 `classifyTask` 取进行中/需关注任务再补最近 20 条其它任务；`history` 只取历史任务；各自独立 offset 游标，stats 始终为全局权威值；不能与增量字段混用。
- **客户端轮询**：有活跃/待关注任务时 2–5 秒（`clamp(pollIntervalMs,2000,5000)`，缺失默认 3000），无活跃 30 秒（`max(pollIntervalMs,30000)`）；`visibilitychange` 隐藏停表、可见清旧 timer 并立即刷新；连续错误指数退避 1s→30s 且保留上次成功数据；创建/动作/回传后立即刷新；卸载清理 timer/监听。`createApi.snapshot` 恒带 `cursor:true`；遇旧服务端（严格 `fields()` 返回 `invalid-input`）自动改发不带 cursor 的旧形状并记住 legacy，后续纯全量分页；响应无游标元数据时同样按纯全量分页。
- **TaskRail 50 条分页**：DOM 窗口化（非虚拟滚动），保留 `nav.ty-task-list`、按钮结构、`aria-current`、`data-list-count`（总数）与稳定 key；翻页按钮 ≥44px，选中项由上层保存，翻页不清空详情/Inspector。
- **工作流图**：`buildWorkflowGraph` 语义不变（≤11 节点、≤8 组、phase/notification/autonomyBudget/当前组/当前任务），新增最近公开事件 chip；`workflowLayout` 改为每个协作关系一条泳道、关系内按时间正序、最多 4 列换行；`WorkflowGraph` 用 SVG `<path class="ty-workflow-edge">` + `marker` 方向箭头连接真实节点，泳道标签显示 source → target，状态色/当前高亮/焦点样式走三主题变量，390px 横向滚动、`prefers-reduced-motion` 关闭过渡、`focus-visible` 保留；顶部状态条复用 1.8.1 结构，未读角标只在 `snapshot.chats.unreadTotal>0` 时出现。
- **基准**：`node test/snapshot-benchmark.mjs` 在隔离临时目录构造 1200 任务（1000 completed + 200 active/attention，60–80 事件/任务），用真实 TaskStore + rpc snapshot 路由（`cursor:true`）、夹具 `projections` 实测（v1.12.0 最近一次）：全量首屏 33 页/1200 任务/约 15.7MB；无活跃 30s 轮询 10 RPC/5min（基线模型 60×33=1980 RPC，降 99.5%）；有活跃增量 P95≈4ms、P99≈31ms、最大 ≈20KB、CPU 降 99.3%、projections 2 次/轮且并发 ≤2、`list=0`、`resetCursor=0`、`TASK_EVENT_GAP=0`。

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

本轮实测（1.8.1）：带宿主 env `npm test` 533/533（0 失败/0 跳过；含统一会话运行时迁移/只读降级、sessionRuntime 固化/回填、RoleManager 收敛、4 分组设置页与旧字段只读、Peer Chat role-session 排除等回归），默认 env `write-safety.test.mjs` 26 skip/0 fail（显式环境 skip 并写明原因）；`node test/ui-acceptance.mjs` 202/202 通过（0 失败；DSH 0.3.0-rc.5 实际前端资产与 React 19.3.1 动态分块，0 未捕获异常；覆盖 4 分组、摘要卡跳转、折叠组无效控件自动展开/聚焦、顶部状态条/显眼设置入口、角色管理草稿保存、390px 三主题与 focus-visible）；0.3 参考宿主 RPC 合同通过（含 `settings/get`/`settings/update` 的 sessionDefaults/roleOverrides 往返、旧权限字段与非法补丁拒绝、运行时解析）。Host HTTP 合同使用真实安装 Cordis、Connection 和工具事件，但部分 controller/workspace 为隔离夹具，不等同于生产宿主。隔离 UI 使用样本 RPC，不连接用户认证标签页、不读取聊天或凭据；真实宿主旧档迁移 smoke 由人工记录。

1.8.2 实测（本仓库 HEAD 12e92c6 + 未提交改动）：带宿主 env `npm test` 555/555（0 失败/0 跳过）；隔离 UI 验收 222/222（React 19.3.1，含历史档案清理入口分离、预览/确认/结果/撤销/回收站、日期分布与清空回收站二次确认、390px 与三主题）；0.3.0-rc.5 参考宿主 RPC 合同通过（含新端点 403 矩阵与参数边界）；`node --check archive-cleanup.js store.js runtime.js rpc.js client.js session-api.js index.js` 通过。真实宿主隔离 smoke（隔离 DSH_HOME/临时 profile）由主会话/人工执行，本任务未执行。

当前版本 `v1.12.3`（在 v1.12.2 基础上修复自动归档 ledger 持久化被临时 observer 失败清空并补上 `source-ledger-unavailable` 重试；架构收敛四期完成：v1.9.0 状态单一事实源/模块开关/Peer Chat 边界、v1.10.0 单一授权投影、v1.11.0 软删除墓碑 + sessionApi v2、v1.12.0 事件日志独立 `task-events.jsonl` + snapshot `cursor` opt-in）已完成本地全量单测（带宿主 env 644/644）、隔离 UI 验收（254/254）、参考宿主 RPC 验收、语法检查与 1200 任务性能基准（11/11 门槛）并已提交发布。真实宿主隔离 smoke（隔离 DSH_HOME/临时 profile 下的软删除清理→回收站恢复/purge、旧 `trash.json` 与内嵌 `taskEvents` 迁移、事件文件崩溃恢复、经纬 replay `deletedTaskIds`/seq 连续；以及 1.8.1 的旧档迁移/设置页、1.8.3 的真实宿主投影延迟/冷启动）仍需人工执行并记录。架构决策记录见 `docs/adr/0003-architecture-convergence.md`（当前为源码仓库未跟踪文档），对应提交历史保留不重写。


1.8.3 实测（最终）：`node test/snapshot-benchmark.mjs` 全部门槛通过（数据见「增量快照与工作流图（1.8.3）」）；隔离 UI 验收 **243/243**（默认 222 项断言零改 + 新增 21 项：状态条/未读角标、工作流 SVG 连线与箭头/泳道/焦点/三主题/390px/reduced-motion、增量 opt-in 与 resetCursor 全量重建、50 条分页与选中保持、visibilitychange 立即刷新）；host-rpc 验收通过（403 矩阵含 `task/events/replay`）；`node --check store.js settings.js rpc.js client.js index.js` 通过；带宿主 env `npm test` **584/584**（含 TaskDetail 按需加载更早公开事件与服务端完整公开事件 replay 回归）。真实宿主 smoke 未执行。
