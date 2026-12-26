# ADR 0001：同砚 v1.3 多角色协作契约

- 状态：已实施（v1.3 已落地；历史决策记录）；v1.4 角色扩展与 v1.5 公开合同见 CHANGELOG 与 ADR 0002
- 日期：2026-12-26
- 范围：v1.3 / M1-P0 后端契约与共享生命周期，以及进入 M2-P1 前必须满足的 gate
- 依据：[`../collab-role-roadmap-v0.8.md`](../collab-role-roadmap-v0.8.md)，尤其 §1–§14

## 背景

同砚当前的创建入口和生命周期以审查为中心。现有 `review.js` 有审查请求预约、独立指纹和 `review` 元数据；`runtime.js` 的 `delegate` 接口负责面向已有目标会话的任务和读写范围；`write-safety.js` 会把 legacy review 任务强制按只读处理。任务 store 另有自己的 request fingerprint。v1.3 要新增角色化的新会话入口，必须兼容以上状态和公开接口，不能把新角色伪装成 legacy review，也不能复制一套队列、恢复器或归档器。

本 ADR 固定对调用者、任务记录和运行时有影响的契约。共享编排的内部函数名、模块拆分和预约记录的具体序列化格式属于实现选择，见“待实现阶段确定”。这些实现选择不得改变本 ADR 的外部语义。

## 决定

### 1. 角色、来源和任务字段

1. 新建会话的角色字段名为 `collabRoleId`。v1.3 只接受内置值 `review`、`develop`、`research`。自定义角色以及其他角色留到 v1.4，不在本期接受未知值或静默降级。
2. 持久化的 `origin` 表示请求来源和兼容/安全分支：新 `collab_spawn` 写 `spawn`；旧 `collab_review` / `review/create` 写 `legacy-review`。来源由入口设置并持久化，调用者不能自行指定或改写。历史记录没有 `origin` 时，只能按可信的 legacy 元数据与既有规则识别；不能因此放宽旧任务权限。
3. 新任务可保存不可变展示快照 `collabRoleId`、`roleLabel`、`titlePrefix`。角色快照用于展示和重启后的角色政策；任务有效权限始终以已规范化的 `accessMode`、`writeScopes`、`repoPath` 为准。
4. 不混用下列已有概念：`taskKind` 继续描述既有任务类别；`participants[].role` 继续表示 `requester` / `reviewer` 关系；`review` 对象继续承载 legacy review 专用元数据。它们都不是 `collabRoleId`，不能拿来标记新 `develop` 或 `research`。
5. `roleTag` 不属于 v1.3。它是 v1.4 对 `collab_delegate` 新增的可选展示标签，与 `collabRoleId`、`roleSessions.roleId` 和经纬 `role.id` 分属不同命名空间。

### 2. 角色默认值与最终权限

角色只提供默认值和协作者政策，不构成写入权限硬上限。每个任务的最终访问授权来自该任务持久化的 `accessMode`、`writeScopes` 和 `repoPath`。

- `review` 与 `research` 默认 `read`；`develop` 默认 `write`。
- 所有 `write` 请求必须在创建新会话之前提供显式绝对 `repoPath`，以及至少一个合法的相对 `writeScopes`。不得从 cwd、工作区默认值或 `suggestedWriteScopes` 生成隐式写授权。
- `writeScopes` 复用现有 `normalizeAccessControl` / `normalizeWriteAccess` 规则：拒绝绝对路径、空段、`.`、`..`、通配符等非法范围，按规范化结果执行。`read` 必须没有非空写范围；无范围的 `write` 直接拒绝。
- 任意角色的调用者都可明确提交合法 `write`。角色标签、提示词、UI 警告和预设不得拦截或扩张该授权。`suggestedWriteScopes` 属于 v1.4 的 UI 草案功能，不自动进入任务有效范围；v1.3 不实现自定义角色或该字段。
- legacy `collab_review` / `review/create` 保留原来的只读行为及 `reviewFullAccess` 权限模式。`reviewFullAccess` 所控制的 `danger-full-access` 不适用于新 spawn，包括 `collab_spawn(collabRoleId=review)`。新 spawn 不因角色名获得更宽的宿主权限。
- 新 spawn 的 `write-safety` 按可信 `origin=spawn` 和任务持久化访问字段判定；legacy review 保持 legacy 分支的只读特判。不得仅凭 `taskKind='review'` 把新 spawn 强制降为只读，也不得因旧记录缺少 origin 而将其改判为可写。
- 范围守卫继续只承诺现有 Host `write` / `edit` 边界。shell、脚本、MCP、Godot 等未受 OS 级完整隔离；文档和任务提示不得宣称 `writeScopes` 是完整沙箱。“不 commit/push”仍是政策要求，不是执行层强制。

### 3. 工具与 RPC

- 新工具为 `collab_spawn({ collabRoleId, task, acceptance, repoPath?, accessMode?, writeScopes?, requestId? })`。`collabRoleId` 必填；v1.3 工具 schema 不接受 v1.4 的 `modelRoute` 或 `roleTag`。
- 新建入口固定使用 RPC `collab/spawn`。旧 RPC `review/create` 和工具 `collab_review` 保留兼容行为，均进入共享创建生命周期中的 legacy review 分支。旧审查界面/入口继续使用其旧字段和回执；新“发起协作”界面调用 `collab/spawn`，不得显示或提交旧 `reviewProvider`、`reviewModel`、`reviewPreset`、`reviewFullAccess`、`reviewSubagents`。
- v1.3 新 spawn 的预设采用内置角色默认：`review` 和 `develop` 请求 `dsh-stack`，宿主缺失时退到 `standard`；`research` 使用 `standard`。新 spawn(review) 使用宿主默认模型。旧 `review*` 模型路由只属于 legacy review；角色级 `modelRoute` 留到 v1.4。
- `collab_delegate` 的参数、权限处理、目标标题/预设、请求指纹和回执语义保持不变。本期不添加 `role`、`roleTag` 或模型字段。
- 选择既有目标会话仍走当前 delegate 语义，不在该路径套用 spawn 角色预设、标题或创建来源。`collab_review` 既有的 source/target 行为、旧回执和错误语义必须保留。

### 4. 新旧会话标题

新 spawn 创建的会话使用以下完整前缀：

| `collabRoleId` | 标题前缀 |
|---|---|
| `review` | `同砚·审查：` |
| `develop` | `同砚·开发：` |
| `research` | `同砚·调研：` |

标题主体先取 task 的短摘要；摘要不可用时才依次使用来源标题、仓库名、来源会话 ID 作回退。完整标题最多 56 个 Unicode code point，截断主体而不截断前缀。创建时保存 `titlePrefix` 与 `roleLabel` 快照。不得将前缀写进 task 正文、requestId 或 sessionId。

既有 `审查：...` 标题不批量改名；旧标题回填继续使用原规则。不能通过历史标题推断或重算角色与权限。

### 5. 共享创建、幂等与持久预约

共享生命周期是实现复用边界，不是把 legacy review 变成 spawn。两者必须共用创建预约/创建确认、任务入队及既有归档基础设施，同时保留各自入口的参数、权限、路由、回执和旧数据分支。

canonical 请求身份至少由调用者/来源会话、规范化角色意图（legacy review 映射为 review 意图）、task、acceptance、规范化 `repoPath`、有效 `accessMode`、规范化 `writeScopes` 和适用的目标意图构成。`origin` 是独立 provenance，**不参与 canonical 请求相等性**。角色展示文案、`roleLabel`、`titlePrefix` 也不能在重试时替换原请求身份。

- 同一来源和 `requestId` 的重复请求若 canonical 输入相同，最多创建一个目标会话和一个任务，并返回已保存回执。alias 与 `collab_spawn(collabRoleId=review)` 必须进入同一 canonical 请求空间。
- 已有回执不得因换入口、重复提交或新角色默认而获得更宽权限；创建时保存的最早 origin 和权限快照不可由重试改写。角色意图、路径、访问模式、写范围、task 或 acceptance 等 canonical 输入改变时，返回确定性冲突，不得创建第二份请求。
- 旧 review 请求指纹和旧 delegate 任务指纹按版本化兼容方式识别。不得为追求统一而重写旧指纹字节语义、令旧 requestId 失效，或把新 `collabRoleId` 加入无 role 的旧 delegate 指纹。
- 先在持久化记录中预留 requestId、canonical 指纹、目标 sessionId、origin、角色与权限快照，再调用宿主创建会话。创建中断或进程重启后按预约恢复，不重复创建目标；恢复过程使用原快照，不重新解释来源或默认权限。
- `delivery-unknown` 表示交付结果未知。重启、换入口或复用 requestId 不得自动重发。按既有 recover 规则由来源核实后处理。

### 6. 归档、派发和运行期策略

- 继续使用现有任务 store、目标会话 lease、归档器与恢复路径，不为角色建立第二套 queue、归档器、恢复队列或定时器。
- 归档写任务不得通过重复回执、派发或恢复自动取消归档。需继续写时，来源先显式取消归档。只读目标的自动恢复仍须验证同砚创建 provenance；普通 delegate 目标不能冒充 spawn 创建目标。
- 已有运行中、结果未消费、固定关系等归档门禁保持不变。`participants[].role` 继续用于 requester/reviewer 关系验证，不放入产品角色名。
- 任务派发、恢复及安全守卫必须从持久化 `origin`、`collabRoleId` 和有效访问快照得到行为；进程内临时状态不是授权依据。新角色政策须在新 spawn 入口可用时注入，并能在重启后从持久快照恢复。不能因 `collab_review` alias 被隐藏而让协作政策一起消失。

### 7. 兼容规则

| 既有或新数据 | v1.3 处理 |
|---|---|
| legacy review 请求 | 保留旧字段、指纹版本、只读执行、旧 `reviewFullAccess` 应用点和回执；不把旧设置带入新 spawn |
| 旧 task 无 `collabRoleId` / `origin` | 仅按可信 legacy `taskKind` / review 元数据用于显示和旧流程；不补算写权限、角色或标题 |
| 旧 `collab_delegate` task | 参数、accessMode/writeScopes、指纹、回执、目标标题/预设不变 |
| 旧浏览器 pending review | 原 requestId 与原字段继续走 legacy review 重试；升级不得清除、改 key 或改路由 |
| 旧设置与旧标题 | 旧设置可读写且只服务 legacy review；历史标题不改，backfill 使用旧规则 |
| spawn request | 新增 role/origin/权限快照；仅新任务适用新契约，canonical 重试遵循第 5 节 |

### 8. v1.3 必须通过的测试门

进入 M2/P1 前，以下行为测试、全量测试和 DSH 0.2.2-rc.5 / 0.3.0-rc.5 `host-rpc-acceptance` 均须通过：

1. **权限矩阵**：三种角色分别以 read/write 运行；read 带非空范围拒绝；write 缺绝对 repoPath、缺范围或范围非法时在创建会话前拒绝；范围内 Host write/edit 放行，范围外与保护路径拒绝。`reviewFullAccess` 不改变 spawn 权限。
2. **legacy/new 分流**：legacy review 仍只读且保留旧 reviewFullAccess 行为；new spawn(review) 按持久化 accessMode/writeScopes 执行、没有 danger-full-access；旧任务缺 origin 时 fail-closed 保持 legacy 行为。
3. **幂等/故障恢复**：review/create、collab_review 与 spawn(review) 跨入口同键相同输入只保留一份；权限/范围/路径/角色意图变更冲突且不升级权限；创建会话前预约、创建后未存回执、派发后未存回执和重启均不产生重复会话/任务；delivery-unknown 不盲目重发。
4. **归档安全**：归档写任务重复回执、派发和恢复均不自动恢复；只读恢复验证来源；普通 delegate provenance 不被误认；运行中/结果未消费/固定关系等既有归档门禁回归。
5. **旧行为与 UI**：旧 review 工具/RPC、旧 delegate 读写与指纹、旧任务/设置/标题、旧待核查请求均可继续；新表单使用 spawn 且不提交旧 review 设置；任务详情显示 origin、角色、有效权限、预设与结果。
6. **政策与重启**：按持久化角色/来源快照注入政策；spawn 可见性变化不丢政策；重启后仍按同一权限和角色执行。
7. **调度不变**：同目标串行，不同目标并行；不新增仓库级锁或工作流调度器。

通过后，由两名独立审查者分别审查“契约/权限”和“生命周期/幂等”，均需 APPROVE；发现问题修复并复审通过后才进入 P1。v1.3 tag/push 仍需单独用户发布授权。

## 待实现阶段确定

以下项目只决定代码如何落实，不得改变上面的契约；若发现与已确认决策冲突，停止并提交来源会话，不自行变更方向：

1. 共享创建编排的具体函数名、文件布局，以及预约、宿主 session create、候选登记/确认、delegate/store 入队和回执写入如何分层。必须只有一个共享生命周期，不得复制 review 状态机或归档管理。
2. 旧记录的识别与回填细节：旧任务缺少 `origin` 时的可信 legacy 识别谓词、回填时机，以及是否保持字段缺失而不回写。已固定的新写入来源值为 `spawn` 与 `legacy-review`；不得引入会改变权限语义的来源值。来源由受信入口决定，缺失来源不能放宽权限。
3. canonical fingerprint 的版本字段、序列化顺序、规范化路径表示和旧 review 指纹迁移/读取实现。测试必须固定跨入口等价、旧记录兼容和写权限变更冲突。
4. review 的 role policy 究竟从 `collabRoleId` 的版本化注册表提供还是作为已验证 plan 的策略输入。不得将 v1.4 的可配置角色/profile/modelRoute 提前带入 v1.3。
5. `collab/spawn` RPC payload/response 的 JSON schema、工具回执是否沿用已有形状，以及 `settings/get` 是否需要增加只读角色展示信息。不得改变旧 review/delegate 合同。
6. 标题摘要的长度和空白/控制字符清理细节、Unicode code point 截断测试向量；总长必须不超过 56，固定前缀必须完整。
7. 双宿主 UI/RPC smoke 的执行范围。后端两宿主 contract 是硬门；若 UI 仅单宿主验证，须在报告中明确列出，不能写成双宿主 UI 已通过。

## 明确不在 v1.3 内

自定义角色、verify/docs 独立角色、角色级模型路由、`collab_delegate.roleTag`、经纬 roleSessions/plan/DAG 对接、公开最终任务读取 API、历史标题迁移、并发策略变化、shell/MCP 强隔离均不属于本 ADR 的 v1.3 实施授权。按路线图留给 v1.4+；不得以“预留字段”名义改动旧公开 schema。

## 参考

- [`docs/collab-role-roadmap-v0.8.md`](../collab-role-roadmap-v0.8.md) §1–§14，特别是 §4 权限、§6 API/数据、§7 幂等/恢复、§8 UI、§11 P0/P1 gate、§14 ADR。
- 当前实现事实：`review.js` review 请求预约/legacy 指纹与回执；`runtime.js` delegate/store 入队及归档写任务检查；`write-safety.js` legacy review 分流；`collaboration.js` 权限规范化和任务指纹；`store.js` 任务状态校验与 request fingerprint；`client.js` 旧 pending review 保存；`archive.js` requester/reviewer 参与关系归档门禁。
