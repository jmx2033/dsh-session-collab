# 更新日志

## [1.12.3] - 2026-12-31

- **修复自动归档 ledger 被临时 observer 失败清空**：`archive.js` 的 `snapshotLedger()` 此前只写 `ready && confirmed && !unknown` 的记录，一次事件流断流/异常帧把记录标成 `unknown` 后，下一次持久化会把 `archive-ledger.json` 写成 `{}`，抹掉此前已确认的 provenance（实测旧临时快照曾有 6 条记录，而当前 ledger 为空；29 个候选会话因此全部卡 `source-ledger-unavailable`）。修复：持久化保留此前已确认的 `lastSeq`（当前有效记录覆盖同 session，临时 unknown/discarded 不再清空旧 provenance；启动恢复失败的磁盘记录也保留待下次重试）。
- **`source-ledger-unavailable` 纳入有界重试**：加入 `ARCHIVE_RETRY_REASONS`（5 分钟起指数退避，上限 1 小时）；重试回调先清理 unknown/discarded/未确认的旧 ledger 记录，避免 `reseedLedgerFromHistory` 因 `ledger.has` 直接跳过；`assess` 在 reseed 后仍 unknown 时也清理记录以便下次重试。
- **回归**：新增 `source-ledger-unavailable` 重试计时器断言、真实 ledger 文件恢复后 observer 异常帧不清空 provenance 的回归；`node --test test/archive.test.mjs` 43/43、带宿主 env `npm test` **644/644**（0 fail / 0 skip）；补充「恢复失败的记录下次 start 能重新确认并归档」「已归档会话带旧 lastSeq 不再重复归档」两条回归。

## [1.12.2] - 2026-12-31

- **显式回传不再被手动切模型/路由后的新 turn 锁死**：`runtime.js` 的 `progress`/`finish` 移除 `assertTaskTurn` 硬拒绝（`CHAT_TURN_NOT_TASK`/`TASK_TURN_MISMATCH`/`TASK_TURN_REQUIRED`），显式身份由 `actor === task.targetSessionId` + `store.transition(ACTIVE_TASK_STATES)` + 写守卫授权投影保证；删去仅供该守卫使用的 `latestTurnBySession` 与 `finish` 的 `allowLegacyUnobserved` 包装。自动捕获/B1 chat-only 轮不自动完成、cancelled/failed/stopped 的 late-result 附注分支等非显式路径不变。
- **角色模型路由表单内联到对应角色卡片下**：`client.js` RoleManager 中点击某内置角色的「模型路由」后，编辑表单紧接该角色卡片下方展开（不再堆在全部角色列表末尾），`client.css` 间距同步收紧；UI 验收断言表单位置为其角色卡片紧邻后继兄弟。
- **回归**：runtime 改写 B1 chat-only 显式回传与 per-message 归属用例，新增「手动切模型产生 chat-only 轮后 progress/finish 成功」「cancelled late-result 附注保留」；UI 断言模型路由表单直接位于对应角色卡片下。
- 验证（实测）：带宿主 env `npm test` **640/640**（0 fail / 0 skip）；隔离 UI 验收 **254/254**（React 19.3.1）；host-rpc 验收通过。真实宿主 smoke 仍待人工执行。

## [1.12.1] - 2026-12-31

- **修复 v1.12.0 事件日志迁移对历史跳号的误拒**：真实旧档 `tasks.json` 内嵌 `taskEvents` 历史上被裁剪过，seq 存在跳号（实测 14271 条事件、251 处跳号，末尾 seq === eventSequence === 14804）。v1.12.0 的迁移校验要求内嵌日志逐条 `seq === previous + 1`，导致 `TaskStore.init()` 抛 `session-collab task event log is corrupt`、`collab_status` 等全部同砚工具不可用（未写任何文件）。修复：内嵌日志与 `task-events.jsonl` 解析都只要求 seq **严格递增**（允许历史跳号）；已提交事件 = 前缀中 `seq <= eventSequence` 的部分且必须以 `seq === eventSequence` 收尾（`eventSequence > 0` 时），缺失末尾/重复/乱序/损坏仍 fail-closed；新追加事件始终从 `eventSequence+1` 连续递增。新增回归：带跳号内嵌日志迁移、带跳号事件文件重开、新提交续号、缺末尾事件 fail-closed。
- 验证（实测）：带宿主 env `npm test` **640/640**（0 fail / 0 skip）；用真实 `~/.dsh/session-collab` 的 tasks.json/trash.json 临时副本验证 init 成功（64 live + 1068 trash 迁移墓碑 = 1132 行，14271 条事件、eventSequence 14804）、重开与 replay 正常、新提交从 14805 起连续；迁移前已备份真实 `tasks.json`/`trash.json`（`.bak-v1.12.1-pre-migration-*`）。

## [1.12.0] - 2026-12-31

- **事件日志独立 append-only 文件（架构收敛第 4 期）**：新增 `task-events.jsonl`（与 tasks.json 同目录，`TaskStore` 选项 `eventsFile` 可覆盖）；每行 `{seq,taskId,type,at,data}`，seq 从 1 严格连续。tasks.json 不再持久化 `taskEvents` 数组（`#write` 剥离），只保留 `eventSequence` 作为提交点；内存 `#state.taskEvents` 保持完整，`appendTaskEvent` 与 mutator/reader 不改。`replayTaskEvents`/`snapshotRead`/`latestTaskEvent` 读取语义、字段、seq、`deletedTaskIds`、游标零改；sessionApi 仍 v2（经纬零改）。
- **提交/回滚协议**：`#commit` 先 append 新事件到事件文件（追加前核对文件字节数 = 已提交长度，残留尾巴先安全裁剪）→ 再原子写 tasks.json（提交点）→ 成功后更新 `#state`、`lastEventSeqByTask`、`eventsBytes` 并发布投影；tasks.json 写失败 → 截断事件文件回上一字节长度并抛错，内存与 lastEventSeq 不推进；截断失败或追加前裁剪失败 → 事件日志标记 faulted，后续写提交一律拒绝（`session-collab task event log is faulted; restart required`）直到重启，新实例 init 修剪后恢复。
- **事件文件解析/init 顺序**：从文件头取最长合法连续前缀 `1..k`（事件结构校验、完整行可解析）；`k ≥ E`（E=tasks.eventSequence）时第 E 条之后一切字节/行（撕裂半行、多余行、跳号）视为未提交尾巴原子重写裁剪；`k < E`、committed 内损坏/缺口/重复、`E>0` 而文件缺失/为空 → fail-closed；tasks.json 不存在（E=0）而事件文件非空 → 裁为空。init 全部校验先在内存完成（内嵌旧 taskEvents 校验/规范化、事件文件解析、recovery、validateTrash/合并/validateState/sequence/requestId），任一失败不写任何文件（不创建事件文件、不改 tasks.json/trash.json）；全部通过后才按序「原子写事件文件 → 原子写剥离 taskEvents 的 tasks.json → 清 trash → 置 state/loaded/发布」。旧内嵌 `taskEvents` 一次性迁移（eventSequence 缺失/大于 lastSeq 时以 lastSeq 为提交点规范化），再次 init 幂等。
- **轮询简化与 cursor opt-in**：事件加载/追加时维护 `lastEventSeqByTask`，`snapshotRead` 直接查表（O(tasks)）不再每轮扫描全量事件。`snapshot` 新增可选布尔 payload 字段 `cursor`（加入 `fields()` 白名单，只接受 boolean，非布尔 → invalid-input）：只有 `cursor:true` 才启用增量并返回六游标字段（`generation/baseSeq/latestSeq/mutationRevision/resetCursor/afterSeq`）；`stats` 保持默认返回；`area` 仍 opt-in；事件精简保持现状。旧客户端带增量字段但不带 `cursor:true` → 忽略增量字段、返回无游标字段的普通全量页（不报错）；客户端 `createApi.snapshot` 始终带 `cursor:true`，旧 v1.11 严格 `fields()` 返回 invalid-input 时自动回退不带 cursor 的旧形状并记住 legacy，后续纯全量分页。
- **测试/基准**：store 新增事件文件基础/重开、撕裂半行与多余/跳号尾巴裁剪、committed 损坏与文件缺失 fail-closed、tasks 写失败截断回滚与 lastEventSeq 不推进、faulted 拒绝写直到重启、旧内嵌迁移失败不写任何文件（B-1）与规范化；rpc 测试 snapshot 调用传 `cursor:true` 并新增无 cursor 软降级全量页与 cursor 类型校验；client 新增 cursor 默认携带与旧服务端回退 legacy 用例；`test/snapshot-benchmark.mjs` 传 `cursor:true` 并适配事件文件夹具。
- 边界：不改 Peer Chat、`settings.modules`、写守卫策略、软删除语义、`task/public-events` 数组下标游标；`sessionApi` 仍 v2；不做事件压缩/归档。
- 验证（实测）：带宿主 env `npm test` **639/639**（0 fail / 0 skip）；隔离 UI 验收 **254/254**（React 19.3.1）；host-rpc 验收通过；`snapshot-benchmark` 全部门槛 PASS（11/11，`resetCursor=0`、`list=0`、`TASK_EVENT_GAP=0`、CPU 降 99.3%）。真实宿主 smoke 仍待人工执行。

## [1.11.0] - 2026-12-31

- **软删除替代 trash 快照（架构收敛第 3 期）**：任务行新增可选三字段同进同退 `deletedAt`（ISO）/ `deletedBy`（`archive-cleanup`/`stale-cleanup`/`manual`）/ `deletedBatchId`（同批 deletedAt 必须相同）；不新增 status（`TASK_STATES`/`isActiveGrantTask` 不变）；`validateState` 校验三字段。`buildActiveIndex` 跳过墓碑（不授予授权、不使 target invalid）。
- **live-only 边界**：`list()`/`listReadOnly()`/`snapshotRead()`/`replayTaskEvents liveIds` 排除墓碑；`create` 幂等查重忽略墓碑（软删除后同 requestId 可重建）、显式/自动 id 不得与任何已有行（live 或墓碑）重复（命中抛错不写盘）；`update/transition/acknowledgeTask/remove` 对墓碑 no-op；`cleanupArchiveTasks` 候选重算与 `cleanupStaleTasks` 按 id 重检跳过墓碑；`init` 恢复循环跳过墓碑。`snapshotRead` 之外的统计/快照/回收站同形状。
- **Store 语义**：`cleanupArchiveTasks`/`cleanupStaleTasks` 改为给候选行打墓碑标记并一次原子写 tasks.json（备份 ndjson 保留，不再写 trash.json）；`remove()` 改为软删除（`deletedBy='manual'`，单行一批，`structural:true`）；`restoreArchiveTasks` 就地清三字段（`skipped: already-restored/not-found`，`conflicts` 保留 `request-conflict`（对 live 行）/ `sequence-conflict`（对其他全部行）/ `sequence-out-of-range` / `invalid-snapshot` / `fingerprint-*`）；`listTrash` 从墓碑按 `deletedBatchId` 分组同形状输出（`scope:null`、`backupPath:''` 合成；items 由 `sanitizeBackupRow` 重算）；`purgeExpiredTrash`/`expireTrash` 是唯一物理删行路径，只删已过保留期墓碑。上述写盘（含 purge/expire）成功均推进 `mutationRevision + snapshotGeneration + baseSeq` 并发布投影，不动 `taskEvents/eventSequence`、不改 live 行 `lastMutationRevision/lastEventSeq`。
- **旧 trash.json 迁移**：`skipTrashInit=true`（`archiveCleanup=false`）时跳过迁移、不读不校验、trash 原样保留（保持 v1.9.0 保证）；模块开启时 `init` 用 `validateTrash` 校验并合并快照为墓碑（taskId 已在 tasks 的跳过），合并后重跑 `validateState` 并显式校验 sequence（正安全整数、≤ state.sequence、全部行唯一）与 requestId（不得与 live 行冲突），任何不合格 fail-closed 不写盘不清 trash；先原子写 tasks.json 成功，再把 trash.json 写空；失败不置 loaded，下次幂等重试。
- **sessionApi v2**：`SESSION_API_VERSION`/`TASK_EVENT_API_VERSION`/`TASK_READ_API_VERSION` 1→2；新增 `ROLE_SESSIONS_API_VERSION=1`（`roleSessions.version` 保持 1；`displayMetadata`/`ROLE_CONFIG_POLICY`/`delegateRoleTag` 版本仍 1）。`task/public-events`（旧别名）响应 `version` 随 `TASK_EVENT_API_VERSION` 变 2，数组下标游标语义不变。`taskEvents.replay`：`liveIds` 排除墓碑 → `deletedTaskIds` 规则不变（软删除/已 purge 都算非 live），返回字段与全局 seq 语义不变；`tasks.get` 默认只返回 live（墓碑 null），新增 `includeDeleted:true` 经 store `getTaskRecord` → runtime `getTask` → sessionApi 返回带 `deletedAt/deletedBy/deletedBatchId` 的快照（publicTaskSnapshot 白名单扩展）；describe 写明参数并新增 `taskDeletion` 说明。
- **回归**：新增 authorization 墓碑忽略；store 软删除隐藏/写 API no-op/同 requestId 重建/墓碑 id 不可复用/remove 软删除/init 恢复跳过墓碑/validateState 墓碑字段/二次清理不冲突/trash GC 与 purge-expire 推进 generation/旧 trash 迁移幂等与 fail-closed/restore 冲突；rpc 增量 cursor 在软删除/恢复/purge 后 `resetCursor:true` 全量回退；runtime `tasks.get includeDeleted`；版本断言更新到 2。
- 边界：Peer Chat、`settings.modules`、写守卫策略（仅投影跳过墓碑）、`task/public-events` 数组下标游标均未改；第 4 期事件日志独立未做。
- 验证（实测）：带宿主 env `npm test` **635/635**（0 fail / 0 skip）；隔离 UI 验收 **254/254**（React 19.3.1）；host-rpc 验收通过。真实宿主 smoke 仍待人工执行。

## [1.10.0] - 2026-12-31

- **单一授权投影（架构收敛第 2 期）**：新增 `authorization.js`（`buildActiveIndex`/`taskGrantAccess`/`authorizationRevision`）；`TaskStore` 维护同步只读投影 `activeIndex` 与 `projectionReady`，在 init 成功、`#commit` 写盘成功及 `cleanupStaleTasks`/`cleanupArchiveTasks`/`restoreArchiveTasks` 成功写盘后统一 `#publishProjection`；写盘失败/回滚不推进投影且已就绪 store 保留上一版投影（`projectionReady` 仅对从未成功 init 的 store 为 false）。
- **`getActiveGrant(sessionId)` 同步 O(1)**：返回 `undefined`（投影不可用，写守卫 fail-closed）、`null`（无 active 授权）、`{kind:'active', taskId, accessMode, writeScopes, repoPath, readOnlyReferenceRoots, authorizationRevision}`、`{kind:'conflict', taskIds}`、`{kind:'invalid', reason}`；授权字段复用 `normalizeAccessControl` 归一化（legacy review 只读、spawn 不降级），索引直接存派生 grant，不按 taskId 线性回查。
- **写守卫迁移**：`installWriteSafetyGuard` 接口由 `{listTasks}` 改为 `{getActiveGrant}`，删除 `KNOWN_COLLAB_TARGETS/knownTargets/lastPolicy` 与全量 `taskPolicy` 扫描；`ensureAgent`、`agent/created`、初始 agents 枚举、`dispose`、`tools/pre-execute`/`execute`、`fs/write|edit|delete-intent` 的 `checkFilesystemIntent` 全部改查投影；`authorizationRevision` 仅随授权字段变化，`dispatching→dispatched`、progress、通知字段变化不打断在途写，授权变更/终态/删除/acknowledge/清理后旧 in-flight 被拒；安装时投影不可用显式失败并保留 previous 注册。
- **回归**：新增 `test/authorization.test.mjs`（投影派生/归一化/invalid/conflict/revision 稳定性）与 store 投影发布点测试（init/commit、写盘失败保留旧投影、stale cleanup 删除未 ack delivery-unknown 后授权立即清除、restore active 后授权重新可见）；write-safety 测试适配 `getActiveGrant` 并新增投影 fail-closed、HMR 无历史记忆、在途 revision 与收窄 writeScopes 拒绝回归。
- 边界：sessionApi v1、`taskEvents`/`eventSequence` 全局 seq、`settings.modules`、Peer Chat 均未改动。
- 验证（实测）：带宿主 env `npm test` **627/627**（0 fail / 0 skip）；隔离 UI 验收 **254/254**（React 19.3.1）；host-rpc 验收通过。真实宿主 smoke 仍待人工执行。

## [1.9.0] - 2026-12-31

- **状态单一事实源（task-states.js）**：新增唯一状态集合 `TASK_STATES`（8 个持久状态）、`ACTIVE_TASK_STATES`（保留 delivery-unknown）、`NOTICE_TERMINAL_STATES`、`CLEANUP_TERMINAL_STATUSES`、`SNAPSHOT_ACTIVE_STATUSES`（7 成员展示判据）与 `isActiveGrantTask` 谓词；`store.js` 保留 re-export 兼容；`collaboration.js`、`write-safety.js`、`rpc.js`、`archive-cleanup.js` 统一引用，删除重复集合与 stopped 特判；未知状态仍 fail-closed。
- **设置分层校验**：`settings.js` 导出 `WRITABLE_SETTING_KEYS` 与 `normalizeModules`；`rpc.js` 复用可写白名单（legacy 只读键、`pinnedCollaborations`、`maxConcurrent`、`schedulingPolicy` 边界保持）；`settings.modules = { peerChat, archiveCleanup, roleManager }` 默认全开，严格三布尔，partial patch 只改传入模块，schemaVersion 仍为 2。
- **可禁用模块（重载生效）**：`effectiveModules` 在 `snapshot`（全量与增量）与 `session/catalog` 返回，客户端据此隐藏 Peer Chat tab/视图、清理入口/面板与 RoleManager；关闭 peerChat 跳过 ChatStore 构造/init/锁目录与 3 工具，相关 RPC 在 dispatch 返回 `module-disabled`；关闭 archiveCleanup 跳过 N1 对账与 trash GC、不注册清理工具入口，清理/恢复/旧异常 RPC 在 dispatch 返回 `module-disabled`；关闭 roleManager 隐藏角色管理与内置角色默认编辑，角色 RPC 在 dispatch 返回 `module-disabled`，新建 custom spawn 返回 `ROLE_MANAGER_DISABLED`，既有幂等重放与已派发任务不受影响。开关在 `settings/update` 保存后需重载生效，启动时以持久化 reviews.json 的 settings.modules 计算。
- **replay 去歧义**：新增 RPC `task/public-events` 与旧名 `task/events/replay` 同实现，旧名保留一版；`describeSessionApi` 仅补 `distinctFromPublicEventsRpc` 说明，不改 `version/字段/事件类型/游标/seq`；sessionApi v1 与全局 seq 零改。
- **Peer Chat 边界放宽与唤醒**：移除 `CHAT_WORKSPACE_MISMATCH`（cwd 字符串精确相等）与 `CHAT_TARGET_NOT_LIVE` 退休；同 DSH 实例的主会话可跨 cwd 互通，目标离线时复用 `runtime.acquireAgent`（`sessionController.resolveAgent` → `agents.resume`）唤醒后再投递，不建任务账本、不授予写权限、不继承 cwd 作为执行目录；归档/roleSession/subagent 仍拒绝。唤醒在落盘前 preflight，失败固定返回新码 `CHAT_TARGET_WAKE_FAILED` 且零落盘、同 requestId 可重试；await 后复检归档/角色防 TOCTOU，chat 内 per-target 单飞避免 chat 自并发重复唤醒（与协作派发同时唤醒同一目标时依赖宿主 `resolveAgent` 原子性，属已记录残余条件）。唤醒成功但 `followup` 抛错时返回 `CHAT_DELIVERY_FAILED`、消息保留 `failed` 且不自动重发；同 requestId 重试返回原失败消息，人工重发需用新 requestId（followup 可能在入队后抛错，可能重复投递）。
- 已知折中：客户端 `client.js` 仍保留与服务端对齐的本地 `DEFAULTS`/`WRITABLE_SETTING_KEYS`（模块工厂不能直接 import 服务端 `settings.js`；服务端 `settings.js`/`rpc.js` 为 strict 权威，`settingsPatch` 按白名单过滤只发可写字段并包含 `modules`）；彻底共享 settings 常量后置为单独改动。
- 验证（实测）：带宿主 env `npm test` **617/617**（0 fail / 0 skip）；隔离 UI 验收 **254/254**（React 19.3.1）；host-rpc 验收通过；`snapshot-benchmark` 全部门槛 PASS（`TASK_EVENT_GAP=0`、`resetCursor=0`、`list=0`、CPU 降 99.2%）。真实宿主 smoke 仍待人工执行。

## [1.8.4] - 2026-12-31

- **状态与写守卫收敛**：`write-safety.js` 与 `collaboration.js` 的 `TASK_STATUSES` 补 `stopped`，`classifyTask(stopped)` 归历史、不计异常，停止任务不再让目标会话被写守卫判 `unknown` 锁死；写守卫移除 `previouslyKnown && matching.length===0 → unknown`（任务清理后放行），保留 `knownTargets` 仅在成功读取时刷新，任务列表读取失败时对已知目标仍 fail-closed；`acknowledged` 的 `delivery-unknown` 不再占用 active 授权；`runtime.delegate` 与 `review.create/spawn` 入口拒绝协作者递归派发（`COLLAB_RECURSIVE_FORBIDDEN`）。
- **提示词与结果协议**：`buildTaskPrompt` 只读任务分支不再出现“只修改完成任务所需的文件”；`collab_progress` 统一为“可选但建议”，`collab_finish` 必须；`stopRequestedAt` 时 `finish` 与自动捕获保留结论转 `stopped` 并标 `lateResult`，不再抛“cannot accept a result”；自动捕获结果标 `autoCaptured:true`，`rpc.projectResult` 公开 `autoCaptured/lateResult`；`recover('abandon')` 清 `acknowledgedAt/acknowledgedBy`。
- **异常任务「标记已处理」（acknowledge）**：任务新增可选 `acknowledgedAt/acknowledgedBy`；`task/action` 新增 `action='acknowledge'`（requester-only、仅 `failed`/`delivery-unknown`、校验 `expectedUpdatedAt`、幂等、不改 `status/result/notificationStatus`、不追加事件、不推进 `eventSequence`）；`classifyTask/taskStats` 与客户端统计一致，已标记任务移出当前协作与异常统计、归入历史档案；Inspector 显示唯一「标记已处理」按钮；rpc/host-rpc 403/边界/幂等回归。
- **清理容量与 Peer Chat**：`TRASH_MAX_BYTES` 32MiB→64MiB、`#writeTrash` 改紧凑 JSON，`TRASH_MAX_ITEMS_PER_BATCH=20000`；`PeerChatView.readFullThread` 分页读取至 `hasMore:false`，修复线程 >50 条只显示最早 50 条。
- **工作流与 UI**：`WorkflowGraph` 顶部常驻主流程链（来源会话→当前委托→目标会话→回传状态），非任务阶段改非交互 `div` + `role="group"`；Inspector 紧凑版显示主流程链；TaskDetail 按需加载更早公开事件已闭合。
- **清理保护 fail-closed**：`chat.js roleSessionIds` 与 `runtime.js archiveProtectionSnapshot` 在 `roleSessions.list` 缺失/非数组时拒绝（`CHAT_ROLE_STATE_UNAVAILABLE`/`conflict`）。
- 验证（实测）：带宿主 env `npm test` **602/602**（0 fail / 0 skip）；隔离 UI 验收 **252/252**（React 19.3.1）；host-rpc 验收通过；`node test/snapshot-benchmark.mjs` 全部门槛 PASS（idle 10 RPC/5min、active P95 4.72ms/P99 20.67ms、CPU 降 99.1%、`TASK_EVENT_GAP=0`）。真实宿主 smoke 与经纬 seq/软删除契约对齐仍待后续。

## [1.8.3] - 2026-12-31

- **持久游标（store.js）**：`tasks.json` 新增可选持久字段 `mutationRevision`、`snapshotGeneration`、`baseSeq` 与任务级 `lastMutationRevision`（`validateState` 只接受非负安全整数，缺失由 `init` 补默认值）。`#commit` 在 mutator 返回且 `changed!==false` 后、`#write` 之前递增 `mutationRevision`（写盘失败 `#state` 与修订号都不推进）；`create`/`applyChanges`/`init` 恢复写给被创建/修改/恢复的任务打同值 `lastMutationRevision`；`remove`、`cleanup-stale`、`archive-cleanup`、`archive-restore` 递增 `snapshotGeneration` 并把 `baseSeq` 推进到当时 `latestSeq`。普通提交只增 `mutationRevision`，不改 `baseSeq`。游标字段不进 `taskEvents`/`eventSequence`，不补写 `task.updated`；`taskEvents` 严格单调与 `replayTaskEvents` 对外形状零改。
- **原子读取（store.js）**：新增 `TaskStore.snapshotRead()`，单次 `#exclusive` 返回 tasks 浅拷贝、`latestSeq`、`baseSeq`、`snapshotGeneration`、`mutationRevision` 与内存聚合的 `lastEventSeq`（按 taskId 取 `taskEvents` 最新 seq，只挂在返回浅拷贝上，不落盘、不污染公开投影）。
- **settings 代际（settings.js）**：`settingsFileGeneration` 随 `settings.json` 原子落盘递增（`writeState` 成功后才生效，写失败不递增）；默认文件 IO 的读路径加 mtime+size 轻量校验的内存快路径（自定义 `fileOps` 的既有读写计数与 1.8.1 迁移/Map 语义不变）；新增只读 `settingsFileGeneration(config)` 供快照组合 `generation={store,settings}`。
- **snapshot 增量（rpc.js）**：默认请求/响应语义零变更（连续 offset 全量分页、100 条/页、400000 预算、全局 stats/首屏/onPartial），只附加 `generation`、`baseSeq`、`latestSeq`、`mutationRevision`、`resetCursor`、`afterSeq`（全量 `resetCursor:true` 且 `afterSeq=latestSeq`）。opt-in 字段 `afterSeq`/`generation`/`baseSeq`/`mutationRevision` 必须同时提供；增量条件写死为两个 generation 分量与 `baseSeq` 完全匹配、`baseSeq<=afterSeq<=latestSeq`、`controller.projections` 存在且无 legacy fallback；增量集合为 `tasks.filter(t => (t.lastEventSeq??0)>afterSeq || (t.lastMutationRevision??0)>clientMutationRevision)`，返回完整公开投影（`projectTask` 剥离内部字段）+ 变更参与者摘要 + 全局权威 stats/settings/autonomyBudget。增量受 100 条/400000 字符预算，截断、投影异常、超时、超 100 条一律 `resetCursor:true` 全量回退；增量只走 `controller.projections`，不调用 `controller.list()`。删除/清理/恢复靠 `generation.store` 变化全量重建，不建墓碑不补事件。
- **stats 缓存**：键为 `(generation.store, generation.settings, mutationRevision, settingsFingerprint, serverDayKey)`，`serverDayKey` 按服务端本地日；只缓存基于完整任务集算出的全局 `taskStats`，任一分量变化/跨日即失效。
- **area opt-in**：`snapshot` 新增显式 `area:'active'|'history'`（默认 `all` 零改）。`active` 按 `classifyTask` 取 ACTIVE∪needsAttention 再补最近 20 条其它任务（不只依赖 `ACTIVE_TASK_STATES`），`history` 只取历史任务；两者都在各自过滤列表上使用独立 offset 游标并返回全局权威 stats；不能与增量参数混用。
- **事件精简**：只对 `completed` 且源事件 > 50 的任务启用——保留 `completedAt`、`result.summary/changedFiles/openIssues/checks`（`projectResult` 新增公开 checks 投影）与最近 50 条公开事件，并确保最后一条可信 `result/completed` 事件仍在其中；这种精简不再标记 `truncated`（完整公开事件经 `task/events/replay` 按需展开）。其它任务保留全部公开事件，`thinking/reasoning` 一律排除。
- **受控回放 RPC**：新增只读 `task/events/replay`（入 `ENDPOINTS`/`dispatch`、`createApi` 与 403 矩阵），字段严格 `{taskId, after?, limit?}`（limit 1..500），按任务公开事件游标分页、复用 `projectEvent` 裁剪并过滤 `/thinking|reasoning/i`，返回 `{version,events,after,taskId,nextCursor,latestSeq,hasMore,generation}`；不改 `sessionApi.taskEvents.replay`。
- **客户端**：`createApi.snapshot(sessionId, offset, options)` 保持默认 payload 零改；新增 `replayTaskEvents`。`loadSnapshot` 只在服务端明确返回完整游标元数据时启用增量，按 id 合并变更任务/会话摘要、以 `resetCursor:true` 全量重建基线并剔除已删任务；无游标元数据的旧服务端/离线夹具保持纯全量分页。自适应轮询：有活跃/待关注任务 2–5 秒（`clamp(pollIntervalMs,2000,5000)`，缺失默认 3000），无活跃 30 秒（`max(pollIntervalMs,30000)`）；`visibilitychange` 隐藏停表、可见清旧 timer 并立即刷新；连续错误指数退避 1s→30s 并保留上次成功数据；创建/动作/回传后立即 `refresh()`；effect 清理 timer 与监听。
- **TaskRail 50 条分页**：DOM 窗口化（非虚拟滚动），每页 50 条，保留 `nav.ty-task-list`、按钮结构、`aria-current`、`data-list-count`（总数）与稳定 `row.key`；前后翻页按钮 ≥44px，选中项由上层保存，窗口变化不清空详情/Inspector；选中变化自动跳到对应页。
- **工作流图视觉升级**：`buildWorkflowGraph` 保留节点 ≤11、组 ≤8、phase/notification/autonomyBudget/当前组/当前任务语义，新增 `latestEvent`（最近公开事件）与按时间正向的关系内箭头；`workflowLayout` 改为每个协作关系一条泳道、关系内按时间正序（旧任务 → 当前/最新任务）、最多 4 列换行；`WorkflowGraph` 渲染真实 SVG 连线（`<path class="ty-workflow-edge">` + `marker` 方向箭头，`TaskDetail`/`Inspector` 两份图 marker id 唯一）、泳道 source→target 标签、状态色/当前高亮/最近事件与回传 chip，三主题变量、390px 横向滚动、`prefers-reduced-motion`、`focus-visible` 与节点按钮语义不退化；状态条复用 1.8.1 顶部条与显眼设置入口，未读角标只在 `snapshot.chats.unreadTotal>0` 时显示。
- **测试/基准**：`store.test.mjs`/`task-events.test.mjs` 覆盖纯字段更新只增 `mutationRevision`、`lastMutationRevision` 打标、`snapshotRead` 原子性/不落盘、写盘失败不推进、恢复写与结构重置；`settings.test.mjs` 覆盖 `settingsFileGeneration` 持久递增/失败不推进/快路径校验；`rpc.test.mjs` 覆盖 generation 任一分量不匹配即 `resetCursor`、增量集合与合并、回退（无 projections/异常/超 100 条/预算）、`task/events/replay` 白名单/分页/过滤/只读、跨日 stats 失效、area opt-in；`client.test.mjs` 覆盖增量合并/基线重建、自适应轮询公式、50 条分页、SVG 流程布局与回放回执校验；`ui-acceptance.mjs` 默认断言零改并新增状态条/工作流 SVG/三主题/390px/reduced-motion/增量 opt-in/50 条分页/visibilitychange 断言；新增 `test/snapshot-benchmark.mjs`（1200 任务隔离基准，不进发布包）。
- **按需展开完整公开事件**：`task/events/replay` 使用完整公开事件列表（过滤 thinking/reasoning 后全部，不 slice），快照仍使用精简列表；TaskDetail 为 `completed` 且事件 ≥50 的精简任务提供「加载更早公开事件」按钮，按 `nextCursor/hasMore` 去重合并并禁用于全部加载后；补 RPC 真实夹具（60 公开事件 + 1 thinking）与 client 回归。
- 验证（实测）：`node test/snapshot-benchmark.mjs` 全部门槛通过（全量首屏 33 页/1200 任务/约 15.7MB；基线模型 60 次/5min×33 页=1980 RPC；无活跃 30s 轮询 10 RPC/5min（较基线降 99.5%）；有活跃增量 P95≈3.1ms、P99≈6.9ms、最大响应≈20KB、CPU 降 99.7%、projections 2 次/轮且并发 ≤2、`list=0`、`resetCursor=0`、`TASK_EVENT_GAP=0`）。隔离 UI 验收 **243/243**；host-rpc 验收通过；带宿主 env `npm test` **584/584**（0 fail / 0 skip，含新增 `task/events/replay` 路由断言）。真实宿主 smoke 未执行。

## [1.8.2] - 2026-12-30

- **历史档案清理**：新增 `archive-cleanup.js`（候选判定/脱敏备份/trash 格式与上限校验/GC 纯函数）；`store.js` 新增 trash 事务域（`cleanupArchiveTasks`/`restoreArchiveTasks`/`listTrash`/`purgeExpiredTrash`/`expireTrash`）与启动假 tombstone 对账（N1，fail closed）；`runtime.js` 新增 `previewArchiveCleanup`/`cleanupArchiveTasks`/`restoreArchiveTasks`/`listTrash`/`purgeExpiredTrash` 与启动一次性 unref 惰性 GC；`rpc.js` 新增 `task/archive-cleanup`（`{dryRun:true,scope}` / `{confirm:true,previewToken,expectedCount,scope}` / `{action:'trash-list'}` / `{action:'purge-expired'}`）与 `task/archive-restore`（`{batchId}` 或 `{taskId}`），严格字段白名单与范围校验；预览返回服务端保存的一次性限时 `previewToken`、`candidates` expected 快照与 `protection`（pins/roleSessionIds），确认只能按该预览快照执行，缺少/失效/重放 token 返回 `conflict`；`client.js` 增加回执校验分支（含 `previewToken` 必填）、独立「清理历史档案」入口/范围面板/预览（状态分布 + 日期分布）/确切数量确认（回传 `previewToken`，冲突后清除预览）/结果/撤销/回收站清单（脱敏字段 + 逐条恢复 + 仅清空已过期，清空需二次确认），`client.css` 增加面板与 390px/三主题样式。
- **范围与保护**：服务端校验全部历史 / 早于 N 天（服务端时钟）/ 按状态列表（completed/cancelled/stopped/failed/delivery-unknown，其中 delivery-unknown 仅走 cleanup-stale）；候选白名单为终态且 `notificationStatus==='consumed'`（仅 completed/cancelled/stopped 可为 `'none'`），缺失/未知通知状态跳过；固定协作、`roleTag` 以 `jingwei:` 开头、`roleSessions.ensure` 创建的全部角色会话目标（当前 + retiredSessions）默认排除且 UI 不提供放开勾选；`cleanup-stale` 同步按同一判据保护。
- **原子性与回滚（C1/N1）**：同一 `#exclusive` 内「按预览快照重检 → 仅删 tasks 行 → 以实际删除集合写 trash.json」；按预览快照重算当前候选集合、逐条比对 expected 字段，并在同一串行域内重新读取保护快照（pins + roleSessionIds 含 retired），候选集合/数量/字段/保护项任一变化（含同数量替换）都抛 `CLEANUP_CONFLICT` 且不删任何任务；`cleanup-stale` 在 store 同一 `#exclusive` 内按候选快照原子重检（`cleanupStaleTasks`），通知状态改白名单（仅 `none`/`consumed`，未知/缺失跳过），`stopRequestedAt` 未终结一律保护；脱敏审计备份 `backups/cleanup-<ts>.ndjson` 先写盘（失败不删任务）；trash 写失败 tasks 未改；tasks 写失败回滚 trash 并撤回备份；启动对账原子重写含假 tombstone 的 trash.json，写盘失败不设 loaded、不继续清理/恢复。
- **事件与 seq 不变量（M1/M2/N3）**：清理与 `remove()` 都不再 filter/重排/追加 `taskEvents`、不消耗或修改 `eventSequence`；`taskEvents.replay` 保持既有字段并新增可选顶层 `deletedTaskIds`（本次返回窗口内涉及、当前 tasks 已不存在的 taskId），写入 `describeSessionApi().taskEvents.replayReturns`/`deletedTaskIdsSemantics`；恢复只放回完整 task 快照，不重放事件、不消耗 seq，回执返回 `restoredTaskIds`。
- **恢复幂等/冲突（N2）**：同 id 内容一致 → skipped；id/sequence/requestFingerprint/requesterId+requestId 冲突拒绝该条并保留 tombstone，不改名/不新 id/不重放事件/不消耗 seq，其余继续。恢复前 fail closed 校验 `snapshot.sequence` 为安全正整数且不超过当前 `state.sequence`（越界 `sequence-out-of-range`、缺失/非法 `invalid-sequence`），`requestFingerprint` 必须存在且匹配（缺失 `fingerprint-missing`）；`validateTrash` 同步校验 `snapshot.sequence`，损坏/篡改的回收站拒绝加载。
- **回收站与 GC**：`trash.json`（7 天、单批 ≤1000、整文件 ≤32 MiB、tmp+wx+rename + 0600）为唯一恢复源；启动一次性 unref 惰性扫描 + trash 变更时惰性剪枝，无常驻定时器；`purge-expired` 只清过期条目且需 `confirm:true + expectedCount` 一致，不做全清；UI 清空回收站第一次点击只显示确认态不发请求，第二次确认才发送。
- **测试**：新增/扩展 `test/store.test.mjs`、`test/task-events.test.mjs`、`test/runtime.test.mjs`、`test/rpc.test.mjs`、`test/client.test.mjs`、`test/ui-acceptance.mjs`、`test/host-rpc-acceptance.mjs`（seq 连续、deletedTaskIds 窗口/hasMore、trash 原子/回滚、假 tombstone 对账、恢复冲突与幂等、恢复 sequence 越界/缺失/fingerprint 缺失/validateTrash 损坏、GC、cleanup-stale 保护与白名单/缺失通知状态/未终结 stopRequestedAt/执行期 pin 变化、预览快照同数量替换/updatedAt 漂移/新增候选/pin 与 roleSession 保护变化/正常确认、通知各状态含 sending/stopRequestedAt/晚到结果竞态、备份失败不删、白名单字段、dryRun/previewToken/expectedCount/403 矩阵/回执校验、入口分离/预览/日期分布/确认/结果/撤销/回收站/清空二次确认/390px/三主题）。
- 验证：带宿主 env `npm test` **555/555**（0 fail/0 skip）；隔离 UI 验收 **222/222**（React 19.3.1）；0.3.0-rc.5 参考宿主 RPC 合同通过；`node --check archive-cleanup.js store.js runtime.js rpc.js client.js session-api.js index.js` 通过。真实宿主隔离 smoke 由主会话/人工执行。

## [1.8.1] - 2026-12-30

- **统一会话运行时 A+C**：新增 `sessionDefaults`（`permissionPreset` + `subagents`）与 `roleOverrides`（仅内置 `COLLAB_ROLE_IDS`、仅这两个字段的差异覆盖）。解析链为“会话运行时显式参数 > roleOverrides[roleId] > sessionDefaults”；`roleDefaultAccessModes` 仍只管任务默认 `read`/`write`，`roleModelRoutes` 仍是唯一模型路由入口，本版不双写、不放进 `roleOverrides`。`accessMode`/`writeScopes` 与会话运行时互不回写。
- **一次性迁移 schemaVersion=2**：旧档首次读取/更新时按 `spawnPermissionPreset` 优先于 `reviewFullAccess` 迁移到 `sessionDefaults.permissionPreset`，`reviewSubagents` → `sessionDefaults.subagents`，`roleOverrides={}`；旧权限字段保留原值只读兼容、不再作为新会话生效来源，`saveSettings` 与 RPC `settings/update` 拒绝写旧权限字段。`loadReviewState` 只读路径迁移写盘失败时降级为内存 Map 缓存 + warn；`updateReviewState` 每次完整读盘→迁移→更新→写盘恰好一次，成功清标记，回调/写盘失败不清标记。
- **会话运行时固化与重应用**：`review.create`、`collab.spawn`（含 spawn(review) 复用）在请求记录中持久化 `record.sessionRuntime`，缺失时回填且不改 `fingerprint`/`accessMode`/`writeScopes`；`acquireReviewAgent` 仅 `config !== undefined` 时读取状态反查固化值，`config === undefined` 绝不读盘、回退 `DEFAULT_REVIEW_SETTINGS` + warn。修改设置只影响未来新会话，已创建会话按固化值运行。
- **设置页 4 分组**：会话与角色（新会话默认运行时、角色覆盖差异表、旧权限只读兼容卡、角色管理入口）/ 协作策略 / 审查与模型 / 历史与运行；顶部摘要卡 `data-jump` 直达并聚焦分组标题按钮，折叠组控件常驻且可聚焦；保存时先定位首个 `:invalid` 控件、自动展开所属组并聚焦/`reportValidity`，不发送 RPC；sticky 保存条与未保存提示；角色管理内的默认访问与模型路由在设置页经 `onPatch` 汇入草稿，由同一保存条提交。390px、三主题与 `focus-visible` 2px 轮廓同步。
- **文案**：README 与插件页说明与原生 subagent 的互补边界、双定位与 Peer Chat 同级通道、`sessionDefaults + roleOverrides` 与任务授权边界、旧字段只读兼容、1.8.2 全量历史清理前瞻（dry-run/自动备份/回收站/撤销，当前不提供）及宿主/验收口径。
- **Peer Chat role-session 兼容补丁**：`peer_chat_send/read/threads/threadDelete` 与 RPC actor 排除 `roleSessions.ensure` 创建的会话（含 retiredSessions）；role session 作为 from/to 或线程涉及均返回 `CHAT_ROLE_SESSION_FORBIDDEN`，不落盘、不 followup、不更新 readBy；roleSessions.list 不可用 fail-closed 为 `CHAT_ROLE_STATE_UNAVAILABLE`；`snapshot.chats` 对 role session 返回空摘要。
- 验证：带宿主 env `npm test` **533/533**（0 fail/0 skip）；隔离 UI 验收 **202/202**（React 19.3.1）；0.3.0-rc.5 参考宿主 RPC 合同通过；`node --check` 通过。真实宿主旧档迁移 smoke 由人工记录。

## [1.8.0] - 2026-12-30

- **Peer Chat MVP**：新增同级对话消息通道（同砚面板「对话」视图）。独立 `chats.json` 与 `chat-store.js`/`chat.js`，不写入任务账本、不占任务 seq、不产生 `task.*` 事件；1:1 线程、显式回复、同 workspace、仅 live 目标、归档目标拒绝、不自动恢复/不自动创建会话；带 hop/限流/未回复/容量上限、幂等指纹与目录锁 fencing/lease 恢复。
- **实时工作流示意图**：任务详情/Inspector 顶部轻量层级图（来源会话 → 关系束 → 目标会话 + 最近组），只复用现有 snapshot/relationshipsOf，不新增轮询/RPC；节点上限 11，保留当前组/当前任务；区分生命周期状态、最近上报 phase、回传/通知状态与 autonomyBudget。
- **B1 事件归属加固**：任务消息归属覆盖 dispatch/autoContinue/启动恢复/fallback；只有 task owner 的 turn 才走任务收尾/续跑/blocked；chat/人工/通知 turn 不误收尾；finish/progress 校验当前 turn task；无 turn 的真实 user/message 不再伪造 turn。
- 工具：新增 `peer_chat_send` / `peer_chat_read` / `peer_chat_threads`；线程删除仅 RPC + UI 人工确认，不向模型暴露删除工具。
- 验证：带宿主 env `npm test` **513/513**（0 fail/0 skip）；默认 env `write-safety` 26 skip/0 fail；UI 验收 **191/191**；host-rpc 合同通过。真实宿主 7 项 smoke 与用户实际使用审核完成后再发布。

## [1.7.6] - 2026-12-30

- **插件级任务协议保护**：`buildTaskPrompt` 保留任务正文原意，并在末尾追加“同砚协议（插件强制，优先于任务正文）”：必须调用 `collab_progress` / `collab_finish` 回传本任务；任务正文中的“禁止/不调用 `collab_*`”只限制创建、委派、取消其他同砚任务，不限制也不得阻止回传本任务。
- **自动收尾归属加固**：移除任意 `user/message` 无条件覆盖 `lastUserMessageBySession`；按 turn 的 user/message 观察与 `agent/inbox/claimed` 归属匹配任务消息，人类追问/通知不会偷走任务指针；completed 未 finish 时自动捕获最终回复；自动收尾失败兜底转 delivery-unknown，不再静默停在 dispatched；纯人类/通知 turn 不误收尾。
- 只读 research/review 会话可正常调用 `collab_progress` / `collab_finish`（已补测试）。
- 回归：`npm test` **466/466**（0 失败/跳过），React 19 UI 验收 **167/167**，0.3 宿主 RPC 合同通过。

## [1.7.5] - 2026-12-30

- 修复经纬等编排器能力探测失败：实际 `service.sessionApi` 对象现在暴露 `delegateRoleTag`（与 `describeSessionApi()` 一致，version 1 / optional true / field `roleTag`）；实际 `roleSessions` 对象现在暴露 `displayMetadata`（version 1 / optional true / fields `roleLabel`、`titlePrefix`）。此前只在 `describe()` 元数据中存在，经纬读取实际对象得到 false，导致 roleTag/display 未发送。
- 回归：`npm test` **460/460**（0 失败/跳过），React 19 UI 验收 **167/167**，0.3 宿主 RPC 合同通过。

## [1.7.4] - 2026-12-30

- **路由池改为下拉可选**：设置页「自动重跑兜底路由池」支持从宿主目录按供应商 → 模型选择加入；已选条目显示可读名称，支持上移/下移/删除，目录外历史条目标记“当前目录不可用”并保留可删；保留折叠的「高级：手工编辑 provider/model 文本」入口并与列表双向同步；保存仍为 `provider/model` 字符串数组。
- **设置页视觉/结构美化**：工作区策略改为紧凑卡片（工作区标题/路径、策略 chips、轻量编辑/删除）与当前生效策略状态条；角色管理改为角色卡片 + 玉色文字「模型路由」按钮，展开样式化路由编辑表单；适配设置弹窗、390px 与墨蓝/宣纸/烟青三主题。
- 修复插件页可读性与旧表述：README 顶部不再堆叠历代版本长文，改为简洁的当前状态/宿主适配；当前宿主更新为 DSH 0.3.0-rc.5（Cordis 4.2.1），旧宿主只作兼容说明；README 路由池说明同步为新 UI。
- 回归：`npm test` **458/458**（0 失败/跳过），真实 React 19 UI 验收 **167/167**，0.3 宿主 RPC 合同通过。

## [1.7.3] - 2026-12-29

- 修复「按工作区覆盖策略」表单要求用户手填 UUID 的问题：新增/编辑策略改为从工作区列表下拉选择（显示工作区标题与路径），编辑已有策略时锁定原工作区；策略列表与当前策略说明也显示工作区名称/路径，不再暴露原始 workspaceId。
- 修复全局设置页显示“当前工作区：未确认”的困惑：无绑定会话时不再显示当前工作区行，改为提示“当前从全局设置打开，没有绑定对话；请在下方按工作区名称选择”；从对话内打开时显示当前工作区名称与生效策略。
- 回归：`npm test` **458/458**（0 失败/跳过），真实 React 19 UI 验收 **146/146**。

## [1.7.2] - 2026-12-29

- **重启后未回传会话自动续接**：DSH 异常退出后，对 `store.init` 标记为 `startup-recovery` 的 `delivery-unknown` 任务（保留原 `deliveryMessageId`），若目标会话仍可安全访问且任务未被停止，自动向原目标发送“继续剩余工作并调用 `collab_finish`”的续跑消息；**不重发原任务 prompt**，不绕过权限/工作区策略/预算。
- 续跑带证据校验与保护：只处理有 startup-recovery 生命周期证据、合法访问模式、无停止请求、无 pending 续跑消息的任务；写任务目标已归档、目标仍在运行、目标不可用或状态无法确认时保持 `delivery-unknown`；最多 **3 次**，持久化 `restartContinuationAttempts` / `restartContinuationAt`，每次写「重启后续跑」事件，投递失败/状态不明不伪造成功。
- 保留旧任务（缺少启动恢复证据）的 legacy 只读自动重排逻辑，不与新续跑重复。
- 回归：`npm test` **458/458**（0 失败/跳过），真实 React 19 UI 验收 **145/145**，0.3 宿主 RPC 合同通过。

## [1.7.1] - 2026-12-29

- **按工作区策略**：新增 `workspacePolicies`（按 workspaceId 覆盖 `enabled` / `proactivity` / `maxAutoCollabPerTask`，字段缺省继承全局）。解析优先级：精确 workspaceId → 当前会话所属 workspace → cwd 匹配 → 全局继承；未知工作区不推断为启用。`enabled:false` 或 `manual` 只拦截隐式自动派发，`exec.explicit=true` 的宿主显式请求仍可用且不计入预算。系统提示与运行时预算共用同一解析结果，`autonomyBudget` / 错误 / 日志带 `workspaceId` 与 `policySource`。
- 设置页新增当前工作区识别与工作区策略列表（新增/编辑/删除），并显示当前工作区生效策略与来源（全局/本工作区覆盖）；严格校验非法字段/值。
- 补齐 1.7.0 迟到修复：`stop` 在 `exec.signal` 中止时快速返回（含 `target.steer` 的 `waitForAbort`）；公开 `TASK_EVENT_TYPES` 增加 `task.stop-requested` / `task.stopped`。
- 回归：`npm test` **450/450**（0 失败/跳过），真实 React 19 UI 验收 **145/145**，0.3 宿主 RPC 合同通过。

## [1.7.0] - 2026-12-29

- **任务终态与停止闭环**：匹配当前 `deliveryMessageId` 的 `blocked` turn 转 `delivery-unknown`，写入结构化 `deliveryError`（`turn-ended-unconfirmed`）与事件，不自动重发、不伪造结果；`task/action stop` 支持 queued 取消与 dispatched 请求停止（requester-only、需 host steer），`stop-requested → stopped` 终态并抑制自动续跑；`stopped` 纳入任务状态、历史/统计/客户端显示；`dispose` 先启动 runtime 清理并等待在途自动收尾/通知工作。
- **自动协作预算硬护栏**：按来源会话 + root request / 当前 Agent phase.turn 维护自动派发预算，成功创建才递增；`maxAutoCollabPerTask=0` 不限制，`manual` 档自动调用被拦截，宿主显式请求可豁免且不计入；超限返回结构化 `autonomy-limit`（used/limit/blocked），`collab_status` / RPC snapshot 暴露 `autonomyBudget`；创建串行原子。
- **再委派保真 + roleTag 端到端**：spawn 任务「再委派」按 `origin` 分流，复制 `collabRoleId / accessMode / writeScopes / repoPath / roleTag / modelRoute`，生成新 requestId；legacy review 保持 CreateReview；`roleTag` 从 `collab/spawn` RPC → review 请求记录/指纹 → runtime delegate args/任务 → snapshot 端到端保留，同 requestId 改标签冲突，无标签旧指纹兼容。
- **清理前预览**：`task/cleanup-stale` 支持 `dryRun` 预览候选数量/ID/跳过原因，确认时按候选 ID 重检资格并用 `expectedUpdatedAt` 删除；UI 显示候选数量与短 ID、二次确认并反馈已清理/保留数；保留 `sent` 回执保护、服务器时钟与竞态保护。
- 回归：`npm test` **446/446**（0 失败/跳过），真实 React 19 UI 验收 **143/143**；覆盖 blocked 终态、stop 权限/steer/stopped、dispose、预算硬护栏与宿主显式豁免、再委派保真与 roleTag、清理预览。

## [1.6.1] - 2026-12-28

- 同砚协作会话新增**回传前自动续跑**：已派发且尚未 `collab_finish` / 自动捕获回传的任务，若目标 turn 因 `max-tokens` 或 `interrupted` 结束，同砚自动向该协作会话发送续跑消息，要求保留已完成进度并立即调用 `collab_finish`；最多 3 次，每次写入「自动续跑」任务事件，超限或续跑投递失败则按既有自动捕获收尾并标注未调用 `collab_finish`。只作用于同砚派发的任务，不改变用户普通对话的全局续跑设置。
- 修复旧异常清理的 3 个保护缺口：`notificationStatus === 'sent'`（已送达但来源尚未消费）不再被永久清理；生产 RPC `task/cleanup-stale` 不再接受调用者传入 `now`，始终使用服务器当前时钟；`TaskStore.remove` 增加 `expectedUpdatedAt` 校验，避免清理与晚到结果竞态删除新写入的结论。
- 回归：`test/runtime.test.mjs` 覆盖 max-tokens 后自动续跑与续跑后 completed 自动收尾；`test/rpc.test.mjs` 覆盖 `sent` 回执保护和服务器时钟；全量 `npm test` **430/430**，真实 React 19 UI 验收 **140/140**。

## [1.6.0] - 2026-12-28

- 明确并强化同砚双定位：**跨对话协助** + **一个对话统领管理其他对话**。固定协作是会话关系而非设置项，从「协作设置」移除「长期固定协作」区块，避免关系数据与配置表单、两套保存语义混在一起；固定/取消固定只在「固定协作」列表与协作详情中管理。
- 任意当前观察会话可直接取消固定：原发起会话已归档或当前不在发起会话时，也能在「固定协作」列表打开协作详情并点「取消固定」；`relationship/action` 保持 `pin` 仅原发起会话、`unpin` 允许当前观察会话，防止别的会话乱固定别人的关系。UI 对非发起会话只显示「取消固定」。
- 回归：`test/rpc.test.mjs` 覆盖原发起会话 pin 与任意观察会话直接 unpin；`test/client.test.mjs` 覆盖详情按钮与来源保护；全量 `npm test` **429/429**，真实 React 19 UI 验收 **140/140**。

## [1.5.10] - 2026-12-28

- 历史档案新增「清理旧异常记录」按钮：按确认后调用新 RPC `task/cleanup-stale`，永久清理超过 24 小时、状态为 `failed` / `delivery-unknown`、且没有待处理回执（`pending/sending/unknown/failed`）的旧任务记录及其任务事件；近期异常、待回执、已完成/已取消记录不受影响，不会删除会话上下文或报告。
- `TaskStore.remove(id, expectedStatuses)` 原子删除任务与对应 `taskEvents`；`runtime.cleanupStaleFailures()` 统一判据；`applyChanges` 仅在显式提供 `updatedAt` 时保留它，便于恢复/测试旧记录。
- 本机已先备份并清理 9 条历史旧异常任务（含 12 月 14 日 `collab-438d5bdc…` 及其旧审查请求），备份见 `~/.dsh/session-collab/tasks.json.bak-cleanup-stale-*` 与 `reviews.json.bak-cleanup-stale-*`。
- 回归：`test/rpc.test.mjs` 覆盖确认要求、清理范围与保留项；`test/client.test.mjs` 覆盖按钮与回执；全量 `npm test` **430/430**（连续三次）、真实 React 19 UI 验收 **140/140**、0.3 参考宿主 RPC 合同通过。

## [1.5.9] - 2026-12-28

- 修正高热情档写死“每任务自动协作上限 2 个”的问题：新增独立设置 `maxAutoCollabPerTask`，默认 `0` 表示**不限制**；设为正整数时，提示词才附加“每任务自动发起的协作不超过 N 个”。`manual` 档仍不自动发起协作，不附加自动次数提示。
- 设置页「协作设置 → 协作热情度」新增“每任务自动协作上限（0 = 不限制）”数字输入；`settings.js`、RPC `settingsPatch`、客户端 `DEFAULTS`/保存校验均校验为非负安全整数；保存后下一次提示词组装即时生效。
- 四档热情度文案保留按需、避免重复派发、不得为使用同砚拆分任务等原则；不再写死固定次数。
- 回归：`test/autonomy.test.mjs` 覆盖默认不限制、上限 3 生效、改回 0 恢复不限制与实时切档；`test/settings.test.mjs`/`test/client.test.mjs` 覆盖默认值/保存/非法值；全量 `npm test` **428/428**，真实 React 19 UI 验收 **140/140**（含上限默认 0 检查）。

## [1.5.8] - 2026-12-28

- 新增 `collabProactivity` 四档设置，控制对话主动调用同砚的热情度：`manual`（最低，只在主人/用户明确要求时使用）、`low`（按需，只有明确要求或权限/安全/数据风险且跨文件无法自证时先说明理由再复核）、`normal`（默认，非平凡改动自测后主动复核，调研/验证按需）、`high`（积极，复杂任务默认先评估 research/verify，多文件/核心逻辑/风险改动主动 review，可并行子任务主动 spawn；固定上限 2 个已在 1.5.9 改为可配置且默认不限制）。
- 所有档位保留底线：不绕过权限/写入范围，不因热情度拆分简单任务，审查者不得再创建或委派审查者；`collab_review` 工具描述改为“是否主动使用由热情度档位决定”，避免与手动/低档冲突。
- 设置页「协作设置 → 协作热情度」提供四档下拉；`settings.js` / RPC `settingsPatch` / 客户端 `DEFAULTS` 与保存校验一致；保存后下一次系统提示组装即时生效（无需重启），启动时从持久化设置加载。
- 回归：`test/autonomy.test.mjs` 覆盖四档提示词差异与保存后实时切档；`test/settings.test.mjs` 与 `test/client.test.mjs` 覆盖默认/保存/非法值；全量 `npm test` **427/427**，真实 React 19 UI 验收 **140/140**。

## [1.5.7] - 2026-12-28

- 新增同砚设置 `hideArchivedCollabSessions`（默认 `true`）：在 DSH「设置 → 归档会话」列表中默认隐藏同砚创建的审查/开发/调研/验证/文档会话（按标题前缀 `同砚·`、`审查：`/`审查:` 识别），只影响显示，不删除、不取消归档、不修改任务记录。
- 可配置：在「同砚 → 协作设置 → 会话归档与历史」取消勾选“归档会话中默认隐藏同砚对话”并保存后，归档列表立即恢复显示这些同砚会话；该开关经 `settings.js`、RPC `settingsPatch` 与客户端表单保存/校验，缺省值保持开启。
- 实现：同砚客户端安装轻量 DOM 观察器，针对 `.dsham_settings` 的归档会话行设置隐藏属性；仅在归档管理器的归档列表中生效，不影响用户自己的开发对话或其他列表。
- 回归：`test/client.test.mjs` 新增归档标题识别、默认隐藏/关闭恢复、分组隐藏断言；全量 `npm test` **425/425**，真实 React 19 UI 验收 **139/139**。

## [1.5.6] - 2026-12-27

- 修复旧失败任务永久滞留“当前协作/异常待处理”：`failed` / `delivery-unknown` 且无待处理回执（`pending/sending/unknown/failed`）的旧任务，超过 24 小时后由客户端自动归入历史档案；顶部异常统计同步排除，记录不删除，仍可在历史中查看。近期异常和待回执任务仍保留当前列表。实测 12 月 14 日 `collab-438d5bdc…` 因此不再占当前视图。
- 回归：`test/client.test.mjs` 新增 24h 过期失败/交接待核实转历史、近期与待回执仍 attention 断言；全量 `npm test` **424/424**，真实 React 19 UI 验收 **139/139**。

## [1.5.5] - 2026-12-27

- 只读参考根安全加固（吸收独立只读评估 `collab-fd3bf92b…`）：设置校验拒绝文件系统根、用户主目录/其祖先、DSH home、`.git/.dsh/.ssh/.aws/.gnupg/sessions/profiles/credentials/secrets`；读取/搜索时继续过滤敏感目录、`.env*`、凭据/浏览器登录/SSH 私钥文件名和 `.pem/.key/.p12/.pfx/.kdbx/.ppk` 扩展。
- 路径判定改用 `realpath` 规范化（不存在目标解析最近存在祖先），阻止白名单参考根内的 symlink/junction 指向外部；仓库/写路径仍独立限制 `repoPath + writeScopes`。本机只读根收窄为 `artifacts/refs/dsh-0.3.0-rc.5`，不再放行整份 refs。
- 核对宿主 0.3 `apply_patch` 经 `fs/write-intent/edit-intent/delete-intent` 走同一写守卫；shell/ops_inspect_local_file/MCP 不在这套逐工具只读集合内，继续仅作协作纪律而非 OS 沙箱。
- 回归：`test/write-safety.test.mjs` 新增表驱动 `read/read_image/grep/glob/ops_grep/ops_glob`、敏感文件与 junction 逃逸测试；`npm test` **424/424**。UI 验收沿用上轮 139/139（本轮未改客户端）。

## [1.5.4] - 2026-12-27

- 失败终态自动通知：自动恢复超时/路由池耗尽把任务落为 `failed`（`failureStage: model-route`）并写 `notificationStatus: pending`，通过新增 `notifyTask` 复用既有失败/完成通知发送、重试、回执消费链路；通知文案明确区分“任务失败”与“完成”，不会伪装结果。
- 可配置只读参考根：`reviews.json` 新增 `readOnlyReferenceRoots`（最多 32 个绝对目录，拒绝盘符/文件系统根和 `.git`），设置页可编辑；投递时快照到任务，`read/grep/glob` 可读取/搜索仓库与白名单根，但写入仍仅限 `repoPath` 内且受 `writeScopes` 约束，参考根不获得写权限。
- `collab_delegate` 路由池补齐：目标当前路由有效时，投递前按同砚已配置路由池生成 fallbackRoutes 存入任务，复用既有自动重试/切路由/失败收口；不把普通 delegate 改成 legacy review。路由/只读根读取缓存，避免每任务读盘拖慢目标队列续派。
- 角色可独立使用不同模型供应商的模型：设置新增 `roleModelRoutes`，内置角色（review/develop/research/verify/docs）各自可配置 provider/model/reasoningEffort/routePool/fallback；自定义角色继续使用自己的 `modelRoute`。`collab_spawn` 优先级为：显式 `modelRoute` > 角色路由 > 同砚默认审查模型 > 宿主默认；角色管理页可分别为每个内置角色选择供应商、模型、推理深度并保存，显式参数仍优先。
- 回归：`npm test` **422/422**（新增 failed 通知/只读参考根/委托路由快照/角色独立模型/设置校验）；`test/ui-acceptance.mjs` **139/139**（DSH 0.3.0-rc.5 实际前端资产与 React 19.3.1，含内置角色模型路由选择保存）。

## [1.5.3] - 2026-12-27

- 修复自动路由恢复在 DSH 0.3 `agent/request-error` 层被原生重试/上下文压缩吞没的问题：`fallback.js` 以 `prepend` 注册失败拦截，已分类的上游/AUTH/HTTP 路由失败不再被无限压缩重试，而是交回同砚状态机完成同路由重试、备用路由切换或终止；`CONTEXT_WINDOW_EXCEEDED` / image offload 仍交回宿主处理。
- 新增自动恢复总时限（5 分钟，自首次路由失败起）；超时或路由池耗尽时把任务落为 `failed`（`failureStage: model-route`、`deliveryError` 明确原因），不再永久停在 `dispatched`。路由候选仍按每路由最多两次尝试和用户配置顺序执行。
- 回归：`test/fallback.test.mjs` 新增 request-error 前置拦截与总时限/失败终态测试；全量 `npm test` **417/417**。待补：失败终态的自动通知、可配置的外部只读参考根。

## [1.5.2] - 2026-12-27

- 公开仓库移除默认路由池配置：删除 `review.js` 中写死的供应商/模型首选和兜底候选名单；`routePool` 默认空列表，不再自动回退到任何内置个人名单。设置页/README 同步删除个人 provider 示例与默认顺序说明。
- 路由只使用用户配置：设置 `reviewProvider + reviewModel` 作为首选；未指定首选时取用户路由池中第一条当前目录可用且支持 `max/xhigh/high/medium/low/off` 的条目；两者都未配置时明确报错提示先配置，不猜测默认模型。用户路由池的过滤、顺序、刷新和自动重跑行为保留；`modelRoute` 与自定义角色路由不变。
- 验证：`npm test` 415/415（0.3.0-rc.5 参考宿主）、`test/ui-acceptance.mjs` 138/138（React 18.3.1 及 DSH 0.3.0-rc.5 实际 React 19.3.1 动态分块）、双宿主 Host HTTP 合同通过。

## [1.5.1] - 2026-12-26

- 新增“同砚发起会话默认权限”设置 `spawnPermissionPreset`：默认 `danger-full-access`（完全权限、无需逐会话审批），可在设置页切换为 `workspace-write`；新建或恢复 spawn 协作角色会话时应用，任务 `accessMode/writeScopes` 守卫仍决定实际读写范围。
- 新增内置角色默认读写覆盖 `roleDefaultAccessModes`：`review / develop / research / verify / docs` 可在“角色管理”中分别切换默认 read/write，自定义角色继续在角色表单配置；角色列表、spawn 预校验与实际 spawn 使用同一有效默认值，任务显式权限优先，write 仍需显式合法 `repoPath + writeScopes`。
- 首屏加载优化：snapshot 使用只读快设置（不再探测完整模型目录）、`listReadOnly` 避免深拷贝全量任务、参与者摘要 16 并发且单投影 800ms 超时、预取最多等 700ms 并带 15s 跨请求缓存；客户端第一页到达即渲染，后续页失败不重复发布中间页，错误文案区分部分加载。快照对畸形/`null` participants 行容错。
- 实测：`npm test` 415/415（对 0.3.0-rc.5 参考宿主）、`node test/ui-acceptance.mjs` 138/138（React 18.3.1 及 DSH Desktop 0.3.0-rc.5 实际 React 19.3.1 动态模块分块均通过）、双宿主 Host HTTP 合同通过；真实任务数据基准见发布说明。实际桌面 0.3.0-rc.5 进程已加载同砚 1.5.1，`collab_status` 正常。

## [1.5.0] - 2026-12-26

- 完成同砚侧 v1.5 经纬对接公开合同：新增 `sessionApi.tasks.get({ taskId })`（`TASK_READ_API_VERSION = 1`），提供版本化、只读安全投影的最终任务读取，含 `summary/changedFiles/openIssues/artifacts/checks` 明细，不返回 `rolePolicy`、内部事件或审查字段；任务不存在返回 `null`。
- `roleSessions` 新增独立、可选、能力协商的 `displayMetadata`：`ensure/create` 可接收顶层 `display`（`roleLabel`/`titlePrefix`），仅用于新建或结构滚动后的角色会话标题，不进入 `ROLE_SNAPSHOT_FIELDS`、`config` 或配置指纹，不重命名已有会话；旧记录形状不变。另声明 `delegateRoleTag` 可选能力，经纬仅在能力存在时发送 `roleTag`。
- 明确边界：v1.5 只做同砚侧公开合同与兼容性；经纬适配器/运行时与跨包联调由经纬负责方同步，不修改经纬仓库。`roleSessions` 仍以全局 `roleId` 为键，模型仍只用 `preset/provider/model`，`reasoningEffort/routePool/fallback` 留在 spawn 角色路由。
- 多角度复审修复：legacy `collab_delegate` 目标在建任务前核验为可验证 primary 会话（拒绝 subagent/未知冷目标）；角色切换清空旧 repoPath/writeScopes，禁用自定义角色不进入新建下拉；公开任务投影对损坏/超长字段 fail-closed 且 task/acceptance 上限与 24000 创建合同对齐。
- 高版本适配：0.2.2-rc.5 与 0.3.0-rc.5 双宿主加载/路由/任务读取验收通过；0.3.0 Cordis 4.2.1 与关键服务/客户端槽位经源码核对保留；同一 client.js 在 React 18.3.1/19.3.1 隔离桥均通过 135/135 组件验收。完整高版本桌面整机 UI 未在本机复现，列为覆盖缺口。
- 新增 ADR 0002；`test/public-task-read.test.mjs`、`test/role-sessions.test.mjs`、真实宿主 `test/host-rpc-acceptance.mjs` 覆盖公开读取、display 能力、原子结果与旧合同回归。当前全量 `npm test` **409/409**、双宿主验收通过；路线图/ADR 保留在源码仓库 `docs/`，不随运行包发布。

## [1.4.0] - 2026-12-26

- v1.4a：新增内置 `verify`、`docs` 角色（共五个内置角色），并新增 `collab_delegate` 可选只读展示/审计标签 `roleTag`；不改变权限、标题、预设、模型与旧无 tag 指纹。
- v1.4b：新增 `custom.<slug>` 自定义角色配置（严格 schema、软删除保留历史且 ID 不复用）、角色管理 RPC 与“角色管理”UI、自定义角色选择/预填、`collab_spawn` 角色模型路由（显式 > 角色默认 > 宿主默认；同角色候选回退、精确校验、失败可见、冻结快照；不改 legacy review 路由与 `collab_delegate` 模型输入）。
- 角色管理/创建/模型路由与旧任务升级兼容经两路同砚独立复审关闭；修复空可选 `systemPrompt`、动态自定义角色选择、旧 review/read 显式路由指纹兼容、软删除后同 requestId 幂等恢复、宿主默认模型快照与角色列表失败重试等缺陷。

## [1.3.0] - 2026-12-26

- 新增 `collab_spawn` 工具与 `collab/spawn` RPC：`review`/`develop`/`research` 三角色新会话入口，角色只提供默认值与政策，任务显式 `accessMode`/`writeScopes`/`repoPath` 决定最终权限；`write` 必须显式仓库绝对路径与合法相对范围。
- 与 legacy `collab_review` / `review/create` 共享创建、幂等、恢复与归档生命周期，但保留 legacy 只读与审查路由分支；`collab_delegate` 既有外部接口不变。
- 新增发起协作 UI、待核查 pending 恢复、确定性 `invalid-input` 解锁、忙碌模态焦点约束与 scope 预检查；两路独立复审通过并补齐双宿主验收。

## [1.2.1] - 2026-12-25

- 修复 DSH 0.3.0（Cordis 4.2）下同砚启动期写守卫安装失败：`write-safety.js` 不再直接访问 `ctx.root`（0.3.0 会抛 `cannot get property "root" without inject`），改为优先使用 `ctx[Symbol.for('cordis.root')]`，旧 Cordis 回退 `ctx.root`；新增对应回归测试。
- 双宿主实测：`node test/host-rpc-acceptance.mjs D:\dsh-plugins\artifacts\refs\dsh-0.3.0-rc.5\app\dsh` 通过（插件 ESM 加载、catalog/settings/styles、关系、访客 403 等），现装 DSH 0.2.2-rc.5 同一验收通过；`write-safety` 22/22，全量 `npm test` 360/360。
- 审查后续修正：过滤模型目录中无有效 `id` 的行，记录 `listModels`/`agentPresets.list` 失败 warning，更新 README 的测试计数与发布包条目（24）。0.3.0 的宿主加载与写守卫已验证；React 19 下的客户端 UI 尚未做真实端到端验收。

## [1.2.0] - 2026-12-25

- 修复/加固「打开同砚个人设置显示『操作未能确认，请刷新核对状态』」的诊断与降级：`rpc.js` 失败时记录 endpoint、原始异常类型/消息/堆栈（不含请求 payload），并在 `details.endpoint` 返回失败请求；`review.js` 的 `getSettings()` 分开记录设置读取、模型供应商目录、可用预设的结果与慢耗时；模型目录 `listProviders` 与每个 provider 的 `listModels` 限时（3s/5s），目录缺失、返回非数组、单项超时或抛错时降级为相应空列表/空模型，不再让整页设置读取失败；预设读取限时 3s。新增“provider 目录读取失败时设置仍能打开”的回归。当前宿主实测 `settings/get`、`session/catalog`、`styles` 均 HTTP 200（约 8.1s/12.0s/2ms）；DSH 0.2.2-rc.5→0.3.0-rc.5 的 `sessionController.list`、`llm`、`agentPresets`、`workspaceRegistry`、`connection.fetch.register` 签名核对未发现断点；rc.4→rc.5 仅 `dsh-client-modules` commit 标识与 `dsh-tool-pwsh` 变化。未在真实 0.3.0 宿主上做端到端验收。
- 修复发布包缺运行文件：把 `index.js` 已导入的 `role-sessions.js`、`session-api.js` 纳入 `package.json.files`（v1.1.10 的 npm 包会漏这两个文件；profile 的 link 安装不受影响）。
- 测试夹具兼容当前 DSH 把共享 `cordis`/工具包放在 `resources/app/node_modules` 的布局；`npm test` 358/358 通过。

## [1.1.10] - 2026-12-22

- 修复「审查者把结论写成普通最终回复、不调用 `collab_finish`，任务永远挂在 `dispatched`」：dispatch 现在把投递消息 ID 记录为 `deliveryMessageId`；runtime 监听 `session/event`，只有在该任务消息被目标会话消费（`user/message` 匹配该 ID）且该轮 `turn/end` 为 `completed` 时，才捕获该轮最后一条助手文字回复并自动调用收尾，写入 `result.summary` 与 `openIssues`（明确标注“协作者未调用 collab_finish；本条由同砚自动捕获最终回复收尾，不是协作者主动提交”）；没有捕获到文字也以说明性结果结束。无关 turn、失败/阻塞 turn、已由 `collab_finish` 收尾的任务不触发。新增 runtime 回归模拟最终回复+turn/end，`npm test` 357/357、runtime 69/69。
- 本版同时包含 v1.1.9 的归档恢复租约死锁修复（`727731b`）与工具等待可中断兜底（`c44645d`）。

## [1.1.9] - 2026-12-22

- 修复严重 BUG「按已归档审查会话派发后 `collab_delegate` 永不返回，整轮对话卡死且无法发新消息/中断，只能强杀 DSH 进程」：`runtime.js dispatch` 已持有目标 `withTargetSessionLease(targetSessionId)`，内部调用 `service.reviews.restoreReviewTarget(targetSessionId)` 恢复归档审查会话时，`archive.js restore` 又申请同一把目标租约 → 外等内、内等外，形成永久 Promise 死锁；任务停在 `dispatching`，没有投递事件，工具调用不返回。修复：`archive.js restore(sessionId, afterRestore, options)` 支持 `{ lease: false }` 复用调用方已持有的同目标租约（默认仍加锁，recovery/RPC 路径不变）；`review.js restoreReviewTarget` 透传 options；`runtime.js dispatch` 的恢复调用传 `{ lease: false }`，外层租约仍覆盖恢复、投递和状态转换。新增 archive 租约回归（持外层租约内恢复不再死锁）与 runtime 参数断言；复现案例 `collab-3d1fe87e…`（会话 28e47fe5→ee55caab）与 `collab-95fee719…`（会话 b03bede4→f871709d）目标均实测已归档且卡 `dispatching`。
- 新增中断兜底：`collab_delegate` 与 `collab_recover retry` 等待投递时通过 `exec.signal` 响应取消，用户停止对话会以 `AbortError` 结束等待，不再被未返回的工具 Promise 锁死（后台 dispatch 仍继续，按任务状态可查询）；新增 runtime 回归（投递中 abort 立即返回，随后任务仍能正常完成）。
- 验证：`npm test` 356/356、runtime 68/68、`git diff --check` 通过；死锁修复提交 `727731b` 获独立复审 APPROVE（审查者以普通消息给出结论、未调用 collab_finish）；`git diff --check` 通过。

## [1.1.8] - 2026-12-22

- 修复「在插件页面找不到同砚」：插件其实已安装并启用（`@local/dsh-session-collab`、active），但 DSH 插件页的显示名回退为包名，页面里搜“同砚”找不到。新增 `locale/zh-CN.json`（标题「同砚」、描述）与 `locale/en.json`（Tongyan），在 `package.json` 声明 `icon: icon.svg`、导出 `./icon` 与 `./locale/*`，并把 `locale` 加入发布文件；宿主重启/重载后插件页会以图标和「同砚」显示（「设置 → 内置插件」仅列内置插件视图，不是本地插件安装列表）。
- 发布包文件数 20 → 22（新增两个 locale 文件）。

## [1.1.7] - 2026-12-22

- 修复 BUG「缺失目标会话的任务每次宿主/插件重载反复重新排队→唤醒失败→遇到问题，拖住对话」：`runtime.js` 只把 `cannot append outside a SessionStore` 判为不可逆错误；而目标会话已不存在时 `sessionController.resolveAgent` 返回 `code: session/not-found` / `session "…" not found`，任务仍保留 `failureStage: resume`、`autoRecoverable: true`，启动恢复 `recoverInterruptedTasks` 每次都将它重排再失败，界面出现「遇到问题 / 1 项待处理」，截图两个案例持续循环。现将 `session/not-found` 与精确的完整 `session "…" not found`（含可选 `(not attached)`）统一经 `isIrreversibleTargetError` 判定：获取 Agent 失败与 followup 失败都落为 `failed / target-unavailable / autoRecoverable=false`，并提示来源重新发起审查，不再自动重试；正常 `temporarily unavailable` 等可恢复错误不受影响。
- 测试：新增缺失目标会话 `sessionController.resolveAgent` 返回 `session/not-found` 的 runtime 回归（failed、target-unavailable、autoRecoverable=false、无 followup）；`npm test` 354/354、runtime 67/67、`git diff --check` 通过；独立复审 APPROVE（仅提示未单独覆盖 `agents.resume`/followup 抛错专项回归与未连真实宿主验证错误对象形状）。

## [1.1.6] - 2026-12-21

- 修复 BUG「面板『正在读取协作关系』几十秒」：`rpc.js` 的 snapshot 每页/每 5 秒轮询都调用 `sessionController.list()` 全量枚举（当时 1903 个会话，热态约 1.1s、冷态更慢）。改为只为当前分页任务的参与会话调用单会话 `projections({ sessionId })` 并缓存（单会话 0–6ms），无投影 API 的旧宿主 fallback 每个 snapshot 共享一次 `list()`，api 缺失/错误/undefined 与旧宿主降级均有告警回归。
- 修复 BUG「投递审查之后没有审查对话（任务 dispatched 无进度）」：复用已自动归档（`temporaryArchiveMinutes=5`）的审查会话时，DSH `ArchivedSessionGate` 在 `agent/pre-step` 拒绝导致 turn/end blocked、消息被 inbox claim 后移除；并非会话被删除。`runtime.js` dispatch 投递前检查 `workspaceRegistry.archivedSessionIds`：只读/审查目标先 `restoreReviewTarget` 并确认已移出归档集；registry 未就绪时 fail-closed 暂不投递并保留自动恢复（后续 registry 注入自动重排）；归档写任务、无恢复接口、恢复失败、恢复后仍在归档集、恢复后状态再次不可用均明确失败且不 followup；确定性归档失败关闭 `autoRecoverable`（含启动恢复分支），避免跨重启重复尝试。新增两条审查会话归档恢复回归与 registry 时序回归。
- 修复 BUG「设置页保存 WorkBuddy Hy4-Flash（`workbuddy/cn:hy4flash-free`）后审查仍走旧模型」：该模型只支持 off/low/medium/high，旧逻辑强制 max/xhigh 判不可用并静默回落旧池。推理等级扩展为 `max → xhigh → high → medium → low → off` 取最高可用者：`review.js` 选路与校验、`fallback.js` 路由解析、`runtime.js`/`write-safety.js` 完整审查路由判断、`client.js` 设置提示与 README 全部一致；high-only 模型显式选择回归确认不再回落。
- 测试：新增快照按需 projections/旧宿主单次 list、归档目标投递前恢复/不可恢复/registry 延迟与恢复中消失、启动恢复关闭自动恢复、high-only WorkBuddy 选路回归；`npm test` 353/353、`node test/ui-acceptance.mjs` 126/126，独立复审（含两轮 CHANGES 修复）APPROVE。

## [1.1.5] - 2026-12-19

- 修复 BUG「宿主启动卡在 Loading plugins…（启动期全量枚举/冷解压所有会话）」：启动期归档巡检改用 `deferReconcile` 延后 20 秒并限制 `workerLimit: 2`，标题回填延后 45 秒；`host-archive.js` 改用单会话 `projections({ sessionId })`，`review.js` 标题回填优先单会话投影，全量巡检先跳过已归档会话。只有宿主缺少 `projections` API 时才走旧 `list()` fallback，且 fallback 使用与失败均记录告警；投影查询抛错或返回 `undefined` 不再退回全量 `list()`。
- 修复 BUG「旧宿主 list 摘要的 `running`/`agentAvailable` 被丢弃，运行中审查会话可能被误判空闲并被归档」：恢复 legacy summary 活动态映射（`running: true → active`，`running: false + agentAvailable → idle`）。
- 修复 BUG「启动/卸载竞态下延迟定时器残留或归档器被复活」：标题回填与延迟巡检定时器均 `unref` 并在 `stop()`/`dispose()`/effect cleanup 时清理；`service.ready` 在初始化、write-safety guard 安装、`archiver.start` 前后检查 `disposed`，guard 安装期间卸载会清理晚到的守卫，卸载后不会重新启动归档器。
- 测试：新增路由回填不退回全量 list、旧宿主 fallback 告警/活动态、延迟巡检 timer `unref` 与 `stop` 清理、ready 前/guard 安装期间/ready 后 effect cleanup 卸载竞态回归；`npm test` 345/345、`node test/ui-acceptance.mjs` 126/126；独立复审 APPROVE。

## [1.1.4] - 2026-12-18

- 审查会话默认「完全权限」：`reviewFullAccess` 默认 `true`，同砚创建/再次获取审查会话时应用宿主 `permissionPresets` 的 `danger-full-access`（sandbox `danger-full-access` + approval `never`）；关闭时应用 `workspace-write`。宿主无权限服务、预设不可用或应用失败时跳过/告警，不阻断审查。
- 设置页新增「审查会话权限」区块两个开关：`reviewFullAccess`（审查会话使用完全权限）与 `reviewSubagents`（审查会话启用子代理，对应 DSH「启用智能体团队协作」，默认 `true`）；`settings.js`、RPC `settings/update` 与客户端保存校验同步支持并严格校验布尔值。`reviewSubagents` 关闭时审查会话不再自动开启（已开启的会在再次获取时关闭）。
- 测试：`test/review.test.mjs` 新增权限预设桩并覆盖默认完全权限、设置开关关闭后新建/再次获取应用 `workspace-write` 与关闭团队模式；`settings/rpc/client` 测试补新开关；`ui-acceptance` 增加两个 checkbox 默认开启、保存关闭与重新打开回显检查。`npm test` 334/334、`node test/ui-acceptance.mjs` 126/126。

## [1.1.3] - 2026-12-17

- 同砚自动创建/获取的审查会话默认开启 DSH「启用智能体团队协作」（`agentTeams.setEnabled(agent, true)`），审查者可使用智能体团队/子代理协助；先读取 `agentTeams.isEnabled(agent)`，已开启时不重复写入，关闭或未知时再开启；宿主无 `agentTeams` 服务时跳过，`setEnabled` 抛错时记录告警但不阻断审查创建/派发。
- 测试：`test/review.test.mjs` 新增团队模式投影桩与用例（创建时开启一次、已开启再获取不重复写、关闭后再获取重新开启、`setEnabled` 抛错仍正常创建/获取并告警、无服务兼容）；`npm test` 333/333、`node test/ui-acceptance.mjs` 125/125。

## [1.1.2] - 2026-12-17

- 修复 `collab_progress`/`collab_finish` 守卫拒绝提示：`taskId` 缺失或不匹配时明确返回当前活动任务的完整 `taskId`（含 `collab-` 前缀），避免模型漏传或去掉前缀后反复失败。`write-safety.js` 提示改为 `collaboration task ID does not match the active task; pass taskId "<id>" (include the full collab- prefix)`。
- 测试：`test/write-safety.test.mjs` 新增回归（缺失/空/错误/去前缀 taskId 均拒绝且提示包含完整 ID；正确完整 ID 放行）；`npm test` 330/330、`node test/ui-acceptance.mjs` 125/125。

## [1.1.1] - 2026-12-16

- 经纬（dsh-jingwei）底座适配契约：`session-api.js` 版本化公开契约（`describeSessionApi`、角色快照/artifacts/checks 校验）；`role-sessions.js` 通用长期 Worker 会话 `ensure/create/restore`（`role-sessions.json` 持久化、幂等并发安全、配置版本策略 `versioned-reuse-structural-rollover`、解档重载、预设回退 `standard`、显式 `sessionId` 的真实 workspace/cwd 严格核验并 fail closed）；`store.js` 全局任务生命周期事件日志（`task.created/queued/dispatched/progress/completed/failed/cancelled/recovered/delivery-unknown/notification-consumed`，单调 `seq` + `taskId`）与按游标重放 `replayTaskEvents`；`runtime.js` finish/late-result 可选结构化 `artifacts`/`checks`（旧调用结果形状不变）；`index.js` 挂载 `sessionApi`/`roleSessions`/`taskEvents` 并扩展 `collab_finish` schema。
- 修复：任务存储启动恢复转为 `delivery-unknown` 时在同一写回事务追加恰好一条 `task.delivery-unknown` 事件；已有角色记录显式传 `sessionId` 的 `ensure`/`restore` 同样核验位置；归档适配器在宿主 `SESSION_QUERY_SOURCE_CONFLICT` 时回退到 state/projections + live agent，仅在明确 idle/running 时给出活动状态，否则保持 unknown；归档器读取历史优先使用注入的 `sessionQuery`。
- 测试：新增 `test/session-api` 相关契约测试（`finish-artifacts`、`role-sessions`、`task-events`、host-archive 冲突回退）；修复测试临时目录清理竞态；`npm test` 329/329、`node test/ui-acceptance.mjs` 125/125。

## [1.1.0] - 2026-12-16

- 自动归档放宽任务关系：同砚创建的审查会话上，由 `collab_delegate` 发来的后续普通任务（`review` 仅有 fallback 元数据、无 `review.preset`/`participants`）不再被判为 `manual-or-external-target`，照常参与归档关系判定；仍要求目标侧关系、终态、结果已消费、无错误、未固定、空闲等全部条件。修复这类审查对话（如 `审查：读取转接词文件`、`审查：（你的上下文非常宝贵，因此`）永不自动归档的问题。
- 测试：`test/archive.test.mjs` 新增普通 delegate 后续任务计入归档关系的用例；`npm test` 313/313（不含并行写入者未提交的额外测试）。

## [1.0.9] - 2026-12-16

- 自动续跑注入来源白名单补全：`xiaofeiyu-bridge`（记忆注入）、`tide-feeling`（潮信身体状态）、`st-stack-loop`、`repeat-tool-reminder` 不再被误判为“另一条用户消息”，修复审查任务上游失败后不重试、不切路由的问题。
- 归档安全修复（复审 R1）：`user/message` 缺失 `source.kind` 时，实时 ledger 与历史重建都按“来源无法辨认”保守标记 unknown；未知非空 kind 仍放行。
- 归档安全修复（复审 R2）：持久 ledger 启动恢复不再要求 `lastPromptAt === null`（仅要求字段存在），与放宽后的投影判定一致。
- 测试：`test/fallback.test.mjs`、`test/archive.test.mjs` 补回归用例；`npm test` 312/312。

## [1.0.8] - 2026-12-16

- 审查预设改为设置项 `reviewPreset`（默认 `dsh-stack`）：设置页从宿主 `agentPresets.list()` 下拉选择；新建审查会话按所选预设创建并记录在 `review.preset`；宿主缺少所选预设（含默认 `dsh-stack`）时自动退化到 `standard`，仍不可用才报错。
- 校验/归档/只读判定接受任意非空 `review.preset`（不再写死 `dsh-stack`）；设置页与提示词同步说明。

## [1.0.7] - 2026-12-16

- 同砚恢复会话改走宿主官方 `sessionController.resolveAgent`（内部 `composeAgent(preset).setup` 挂载 preset 全套工具）；修复暂停/重载后被同砚唤醒的会话只剩 109 个全局工具、`pwsh`/`read`/`edit`/`grep`/`todo_write`/`skill` 等 27 个预设核心工具缺失报 `unknown tool "..."` 的问题。已释放的旧插件实例不再响应延迟的 `workspaceRegistry` 注入回调。
- `write-safety` 去除工具名白名单，只保留 `write`/`edit` 的只读禁止与 `writeScopes` 校验，以及 `read`/`grep`/`glob` 等的 `repoPath` 路径边界；shell/PTC/技能/MCP/Godot 及其他任意工具全部放行。
- 自动归档放宽：同砚创建的审查会话即使用户发过消息（`继续` 等，`lastPromptAt` 非空 / `ledger.user`）也照常归档；不再因未知/自定义来源类型把 ledger 判为 unknown；支持重启后从 `sessionQuery.readSession` 的完整事件历史重建缺失 ledger（seq 连续 + 消息封套完整 + cursor 对齐）。

## [1.0.6] - 2026-12-16

- 冷启动时 `workspaceRegistry` 尚未就绪会让 `recoverInterruptedTasks` 提前返回且不再重试，导致重启前中断的只读任务永久停在 `delivery-unknown`。现在记录恢复是否完成，并在 `workspaceRegistry` 注入就绪后自动补跑一次恢复与派发。

## [1.0.5] - 2026-12-16

- 写安全守卫监听器改挂在宿主 root 上下文（而非会被 HMR 卸载释放的插件 ctx），并在守卫中缓存每个目标最近策略：插件卸载等待目标静默的 30 秒窗口里旧守卫仍能正常工作，不再出现旧监听器被移除、所有工具以 `task state is unknown; execution is denied` 被拒的问题。
- 守卫安装注册表键改为稳定的 host root：HMR 每次产生新插件 ctx，新实例无需依赖旧 ctx 即可找到并强制清理旧实例守卫与监听器。
- 账号并发限制 `gateway_concurrency_limit: Concurrency limit exceeded for account, please retry later` 也纳入自动重试：无 HTTP 状态码也同路由重试一次，两次失败后切下一备用路由。

## [1.0.4] - 2026-12-16

- 上游暂不可用类错误（`upstream_error: Upstream service temporarily unavailable`、`upstream_error: Upstream request failed`、`upstream_error: 站点出错了...`、`Upstream HTTP/2 stream failed` 等无 HTTP 状态码/非 AUTH 的 PI_AI_ERROR）纳入自动续跑：同一路由重试两次（第 1 次失败后同路由 attempt 2），两次仍失败则切换到下一备用路由。

## [1.0.3] - 2026-12-16

- HMR 换新模块实例时，写安全守卫注册表改为跨模块共享（globalThis Symbol），新实例安装成功后接管清理旧实例遗留守卫；修复卸载超时保留守卫后监听器被框架移除、旧守卫以 task state is unknown 拒绝全部工具的问题。
- 认证类错误（code=AUTH 或密钥无效/认证失败消息）即使没有 HTTP 状态码也自动进入同路由重试并切换下一路由，不再因“没有可核实 HTTP 状态”停止自动续跑；reason 显示“认证错误（AUTH）”。
- 同对话后续唤醒（重派/续跑）时，若会话当前模型是完整且可解析的可用路由，沿用并同步回 review 记录，不再强制切回旧的已失效主路由导致重新路由；当前路由不可用时仍恢复记录路由。
- 修复后续唤醒时模型自动切回旧主路由导致反复 fallback 的问题。

## [1.0.2] - 2026-12-15

- 已取消或失败的任务上，受派审查者晚到的 `collab_finish` 结论不再丢失：保留原终态，把结论写入结果附注（`lateResult`）并追加一条过程事件；不伪造完成状态、不发送完成通知。身份边界不变（仅受派会话可提交）。

## [1.0.1] - 2026-12-15

- 只读审查任务放行 `skill`/`load_skill`/`use_skill`/`vision_toolkit_activate`（写任务与未知工具仍拒绝），任务提示说明可只读加载技能说明。
- 审查目标工作区成员登记丢失但 cwd 能解析到同一工作区时接受其身份，修复误报 `is not attached to workspace`。
- 恢复游离会话时模型选择无法持久化，仅当 agent 实际路由（provider/model/推理深度）与记录完全一致时继续，其它情况仍严格失败。
- 目标会话脱离宿主 SessionStore 时（resume 或投递阶段）标记为 `failed/target-unavailable/autoRecoverable=false`，不再循环重排并提示重新发起审查。
- 写守卫卸载等待目标静默加 30 秒上限，超时记录警告后继续卸载，避免 HMR 永久卡在 `unloading`。

## [1.0.0] - 2026-12-15

首个正式发布版本。

- 同砚跨对话协作、独立审查、任务队列、进度回传、关系视图与历史档案。
- 审查会话固定 dsh-stack、模型路由与自定义兜底路由池、统一自动归档等待和受保护归档/恢复。
- 失败/中断自动续跑、旧任务类型与访问模式防护、审查标题生成与回填。
- 新开审查自动归档同来源旧审查对话。
- 只读任务允许搜索与脚本/测试实测并保留写工具边界，设置页显示版本号。
