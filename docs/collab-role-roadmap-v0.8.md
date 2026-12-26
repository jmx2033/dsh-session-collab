# 同砚多角色协作与完整路线图（v0.8）

日期：2026-12-25
状态：已按 GPT v0.7 的最后两项 CHANGES（spawn(review) 与 legacy 设置分离、公开任务读取必须能取最终 artifacts/checks）修订；上级已 APPROVE v0.7；待最终复签，用户确认前不实施。
基线：v1.2.1（`551443b`），测试夹具提交 `d83e3f7`，双宿主单测 360/360；当前没有角色/多入口实现。

## 1. 目标与已确认决策

把同砚从“审查专用”扩展为多对话协作开发的基础：新建协作会话可选角色，统一标题前缀，角色只提供默认值和政策，任务实际权限由 `accessMode` / `writeScopes` 决定。长期继续扩展到 `verify`/`docs`、自定义角色、角色级模型路由、`collab_delegate` 角色标签，并与经纬插件共享角色配置和任务/会话层。

已确认：
- 首期角色：`review`（审查）、`develop`（开发）、`research`（调研）。`verify`、`docs` 暂并入 `review`/`research`/`develop` 的验收标准与写范围。
- 标题前缀：`同砚·审查：`、`同砚·开发：`、`同砚·调研：`；仅新会话标题使用，不改历史标题，不进入 task 正文、requestId、sessionId。
- **术语约定（v0.7 起全文适用）**：新会话角色 ID 用 `collabRoleId`（v1.3 为内置枚举，v1.4 可含 `custom.<slug>`）；`collab_delegate` 只增加可选的展示型 `roleTag`（命名空间 `system:id`，不是角色配置 ID，不参与权限/标题/preset）；`roleSessions.roleId` 与经纬 `role.id` 是既有独立命名空间，不因本文的 `collabRoleId` 改名。下文简写“角色”一般指 collabRoleId，只有明确上下文才指 roleTag。
- `collab_delegate` 首期保持旧接口/旧语义，不加 `role`/`preset`；给已有会话的开发任务继续用其既有 `accessMode`/`writeScopes`。
- 新增 `collab_spawn` 作为通用新建入口；`collab_review` 和现有 `review/create` 保留，共用创建、幂等和归档编排，但保留 legacy review 权限/回执分支，不建第二套状态机。
- 用户确认：角色只给默认，**不作为权限硬上限**；任何角色显式 `accessMode=write` + 合法 `writeScopes` 都可写；默认 review/research=read、develop=write（write 必须给路径和范围）。`reviewFullAccess` 的宿主 `danger-full-access` 只保留在旧审查专用路径，不扩散。
- develop 默认 DSH agent preset 用 `dsh-stack`，宿主缺失退 `standard`；research 用 `standard`；新 `collab_spawn(review)` 默认 `dsh-stack`（缺失退 `standard`）+ 宿主默认模型；旧 `review*` 设置/模型/路由只服务 legacy review 入口。
- 接受当前软边界：write-safety 对 Host `write/edit` 强制，shell/脚本/MCP/Godot 等写入并非 OS 级隔离；“不 commit/push”是协作者政策，不是技术保证。若未来要求全路径强隔离，另立执行层项目。
- v1.3 不做自定义角色、角色级模型路由、可配置角色设置（不做 `collabPresets`），不改历史标题，不改并发策略；这些留 v1.4+。

## 2. 非目标（v1.3）

- **仅限 v1.3**：以下推后项在 M3/v1.4、M4/v1.5 及 §16/§17 中有明确规划，不是永久不做。
- 不把角色当权限等级，不以角色判断能否写。
- 不重命名旧 `审查：...` 会话。
- 不改变 `collab_delegate` 的参数、指纹和回执兼容语义。
- 不增加第二套任务运行时、恢复队列、归档队列或定时器。
- 不把 Host 权限模式（如 `danger-full-access`）变成新角色的默认。
- 不宣称 writeScopes 是完整 OS/进程沙箱。

## 3. 角色目录（v1.3）

| roleId | 展示名 | 标题前缀 | 默认 accessMode | 默认 agent preset | 默认政策 |
|---|---|---|---|---|---|
| `review` | 审查 | `同砚·审查：` | read | `dsh-stack`（缺失退 `standard`）；模型用宿主默认（v1.3）；旧 review 设置/模型只服务 legacy review 入口 | 只读审查证据、结论、openIssues；不递归派审查者；不自动改代码 |
| `develop` | 开发 | `同砚·开发：` | write | dsh-stack（缺失退 standard） | 在授权范围改代码、自测、报告 changedFiles/checks/结论；不自动 commit/push |
| `research` | 调研 | `同砚·调研：` | read | standard | 默认只读调查、比较、给证据和建议；显式 write+合法范围时可按授权写入 |

角色只是默认值 + 标题 + 目标政策。默认值可被任务显式字段覆盖（见 §4）。`research` 覆盖代码/文档/依赖调查；`docs` 用 `develop` + 严格文档 `writeScopes`，`verify` 用 `research`/`review` 的验收标准表达。

## 4. 权限模型（用户确认的放宽版）

- 最终权限由任务上的 `accessMode` + `writeScopes` + `repoPath` 决定，角色只提供默认。
- `accessMode='read'`：必须没有非空 `writeScopes`；`write` 一律拒绝。
- `accessMode='write'`：必须给出绝对 `repoPath` + 非空、合法的相对 `writeScopes`；缺任一项在创建会话**之前**拒绝。`writeScopes` 不允许绝对路径、`..`/`.` 段、空段、越界路径。
- `role=review` / `research` 默认 read；调用者显式传 `accessMode='write'` + 合法范围时可写（这是对“角色不作硬上限”的用户决定）。审查角色写代码会在任务/详情中显式提示偏离审查独立性。
- `role=develop` 默认 write；未提供范围时创建直接报错，不降级只读、不把工作区推断为写授权。
- 角色不能提升宿主权限。旧 `reviewFullAccess` 只作用于旧审查创建/兼容路径；非审查角色沿用宿主既有权限设置，不继承 `danger-full-access`。
- `repoPath`：`read` 任务可按现有来源/工作区规则推断或使用默认工作区；**任何** `write` 任务（包括 develop 默认 write 以及 review/research 显式 write）都必须在创建前得到**显式绝对 repoPath**，不得从 UI 当前目录或调用者 cwd 静默推断。
- `write-safety` 是实际执行守卫。继续复用 `normalizeAccessControl`/`normalizeWriteAccess`，不复制权限算法；`accessMode='write'`+scopes 只放行授权范围，`accessMode='read'` 任务写工具拒绝。边界说明写入文档：shell/脚本/MCP/Godot 等不被完整强隔离，`no commit/push` 不是硬保证。
- **legacy review 与 new spawn 必须分开**：现有 `write-safety.js` 对 `taskKind==='review'` 强制只读，旧 `collab_review`/`review/create` 记录保留该行为与旧 `reviewFullAccess` 权限策略；新 `collab_spawn`（包括 `role=review`）以持久化 `origin=spawn`（名称在 P0 ADR 固定）标识，按持久化 `accessMode`/`writeScopes` 执行，即使显式 write 也不得继承 `reviewFullAccess` 的 `danger-full-access`。旧记录缺失 origin 时按 legacy review 规则处理；不能伪造旧 `review` 元数据承载 develop/research。
- 同 `requestId` 跨 `collab_review`/`review/create` 与 `collab_spawn(collabRoleId=review)`：若已有请求回执，返回原回执且**不得升级权限**；若角色意图/accessMode/writeScopes/repoPath 改变，返回确定性冲突；origin 只作 provenance/执行来源。alias 共享生命周期不等于共享旧权限副作用。
- 已存在目标会话的 `collab_delegate` 旧任务权限逻辑不变；新 `spawn` 的权限校验只用于新建流程。

## 5. 命名与标题

- `sessionTitleFor(role, taskSummary, sourceTitle, sourceId, repoPath)`：主体取 task 的短摘要；源标题/仓库/ID 只作回退。
- 前缀固定（`同砚·审查：` 等），完整保留前缀后截断主体；总长 56 个 Unicode code point（按 code point，不按字节）。
- 仅新建会话时把标题和 `titlePrefix` 快照写入任务；不反推角色、不改 requestId/sessionId、不改 task 正文。
- 旧 `审查：` 标题保留；旧标题回填继续旧规则（不能换成新前缀函数批量重命名）。旧任务无 role 时只影响展示，不重算权限。

## 6. API / 数据契约

### 6.1 工具与 RPC

- `collab_spawn({ collabRoleId, task, acceptance, repoPath?, writeScopes?, accessMode?, modelRoute?, requestId? })`：只创建新独立协作会话；`collabRoleId` 必填枚举/已注册角色 ID。`modelRoute` 为 v1.4 可选显式模型输入（ADR 定字段，如 `{agentPresetId?, provider?, model?, reasoningEffort?}`），只作用于本次新建会话并计入指纹/快照；不接受后改已有会话。返回任务/回执形状与现有 `collab_review` 对齐。
- `collab_review(task, acceptance, repoPath?, requestId?)`：保持旧参数/回执，与 `collab_spawn(collabRoleId=review)` 共用 canonical 请求身份、创建编排和同一 `requestId` 命名空间，但走 legacy review 权限/回执分支（不等于无差别等价）；同一请求已有回执不升级权限，输入变更按 §4/§7.2 冲突处理。
- `collab_delegate`：不改旧参数、不加 role/preset/模型字段，不改已有目标标题或预设；新任务使用其现有 `accessMode`/`writeScopes`。v1.4 只新增可选 `roleTag`（展示/对账标签，见 §16.4）。
- RPC：新 RPC 固定命名为 `collab/spawn`，保留 `review/create` 为兼容 alias；`settings/get` 只增加必要角色展示字段或保持旧形状（P0 ADR 决定，不新增设置白名单外的任意键）。沿用 request envelope `{type:'client-request', rpcId, method, payload}`。
- `collab_review`/`review/create` 是 legacy review 入口；`collab_spawn(collabRoleId=review)` 是新 spawn 入口。两者共享创建编排和 requestId 命名空间，但权限语义按 §4 隔离；UI 新发起协作走 `collab_spawn`，旧审查入口仍兼容。
- `collab_status`/任务快照/客户端投影统一展示有效 role、标签、权限、标题前缀和 agent preset。

### 6.2 Task 字段

- `task.role`：`review | develop | research`（新任务）；旧任务可无。
- 新增不可变快照：`origin`（`spawn`/legacy 区分，名称 P0 ADR 固定）、`roleLabel`、`titlePrefix`、`agentPresetId`、有效 `accessMode`、有效 `writeScopes`（详情/恢复/展示用）；与既有 `taskKind`、`review`、`participants[].role` 分离。新 `collab_spawn` 必须写 `origin` 快照；旧任务缺失时按既有 `taskKind`/可信 review 元数据做 legacy 兼容。
- **不使用 `taskKind==='review'` 来表示 develop/research，也不伪造 `review` 字段**；预览/任务对象保持 review 专用字段只在 review 路径填充。
- 旧任务兼容：`taskKind==='review'` 或可信旧审查元数据用于展示/旧回填；否则显示“未标角色/定向委派”；绝不因缺 role 重算已存权限或标题。旧 `review.preset` 保留含义，不与宿主 `agentPresetId` 混用。

## 7. 共享创建生命周期、幂等与恢复

### 7.1 创建

抽取一个接收**已验证创建计划**的共享编排，覆盖：
参数校验 → 规范化与指纹 → 请求锁/持久预约 → 工作区与有效 preset 解析 → 注册创建候选 → 创建或接回预约会话 → 验证实际预设/模型 → 应用角色解析后的策略/权限 → 通过原 delegate/store 入队派发 → 保存回执。

review 专用逻辑保留为分支/钩子：旧审查设置、模型/route 回退、source/已有 target 选择、归档观察器、模式应用、旧元数据与旧 RPC 合同。review 与 spawn 共用创建、幂等和归档生命周期，但不把 review 的 `danger-full-access`、审查路由等参数全局套给 develop/research。新 `collab_spawn`（含 role=review）不继承旧 reviewFullAccess 的 `danger-full-access`；legacy `collab_review`/`review/create` 记录继续按旧 review 分支/旧宿主权限策略，二者以持久化 origin/入口快照区分，不能只靠 `taskKind` 猜测。

### 7.2 幂等

- 区分两层幂等：review 的创建请求预约（source+requestId+输入指纹）与 store 的任务请求指纹。两层都必须纳入规范化角色意图（`collabRoleId`/legacy review identity）、task/acceptance、repoPath、accessMode、writeScopes、旧有目标意图；**`origin` 是独立的安全 provenance/执行来源快照，不作为同键相等性输入**，否则 legacy review 与 spawn(review) 永远无法跨入口同键。origin 仍单独持久化并决定旧/新权限路径，不能被调用者改写或用来升级权限。
- 共享 canonical 请求空间：`collab_review`/`review/create` 与 `collab_spawn(collabRoleId=review)` 同 requestId 时，先按同一 canonical 请求身份比较（旧记录用版本化兼容规则）；已有且一致返回原回执、**不升级权限**，并保留最早 origin/权限快照；若角色意图、路径、accessMode、writeScopes 或目标意图改变则确定性冲突，不建第二个会话/任务；origin 不同但其余相同仍返回原回执，不重建、不改写 origin。`collab_delegate` 的旧指纹保持原样，不能因新角色字段改变。
- 预约记录（source + requestId + canonical 输入指纹 + 目标 sessionId + origin/角色配置快照 + 权限快照）在创建会话前持久化；创建中崩溃重启能按预约续建，不重复建目标。
- 前端待核查请求记录保存 role/accessMode/writeScopes/origin与 requestId，旧待核查记录继续走旧 review 重试；不能为了升级丢弃记录或换 key；旧记录不补算新 role。

### 7.3 恢复/归档

- 继续使用现有归档器、创建来源、目标 lease 和恢复队列；不为角色新增定时器/队列。
- 只有插件确实创建的只读目标可自动恢复；归档的写任务在重复回执、派发、恢复三条路径都不自动取消归档；需要继续写仍按现有规则由来源先取消归档。
- delivery-unknown 不因重启、换入口（review↔spawn）或新角色而盲目重发。
- 已有门禁保留：运行中/结果未消费/固定关系的目标不归档；保留 requester/reviewer 参与关系检查，角色标签不能写进导致归档永不满足的 participant role 字段。
- review/develop/research 的恢复验证只识别有 provenance 的已创建目标；不要把普通 delegate 历史目标当同砚创建的目标。

## 8. UI 与设置

### 8.1 发起协作

- **两个入口分开**：`发起协作` 新表单只使用 `collab_spawn`，角色为 review/develop/research；legacy `发起审查` 入口继续使用 `collab_review`/`review/create`，保留旧 source/已有 target/旧审查预设/旧模型字段/旧 reviewFullAccess 和 legacy 回执。新表单不会显示或提交 `reviewPreset/reviewProvider/reviewModel/reviewFullAccess/reviewSubagents` 等旧审查字段，也不会应用 `reviewFullAccess`。
- 新表单选择 review：默认 read，显示角色默认 preset（dsh-stack→standard）与宿主默认模型（v1.3）；也显示 accessMode 覆盖与 writeScopes 输入；显式 write+合法范围时警告“偏离独立审查性”，不阻止授权。（v1.4 后新 spawn(review) 可用角色 modelRoute，但仍不使用旧 review 设置。）
- 选择 develop：显示 repoPath（必须显式确认）+ writeScopes（默认 write，必填）；显示默认 preset（dsh-stack→standard）。
- 选择 research：默认 read，但同样显示 accessMode 覆盖与 writeScopes 输入；显式 write+合法范围时给范围警告，不阻止授权。
- 所有写选择（包括 review/research 的 override）都要求绝对 repoPath + 非空合法 writeScopes；缺失即校验失败，不静默推断。
- 选择已有目标会话：继续 delegate 路径并按其现有 accessMode/writeScopes；不暗示会重装角色、改标题或改已有预设。
- 新会话标题预览使用 `同砚·<角色>：…`；按钮/错误文案按角色泛化；legacy review 入口仍可单独调用。

### 8.2 详情与待核查

- 任务详情显示 origin/角色、有效 accessMode/writeScopes、实际 agent preset、标题前缀、结果与检查；原审查专属字段只对 review 显示。
- 事件/时间线沿用现有客户端投影；旧审查字段/事件不变。
- 待核查/失败请求表单显示并保留 origin/role/accessMode/writeScopes；同一 requestId 改变输入时前端明确提示冲突，不悄悄重发；旧待核查记录按旧 review 流程重试，不补算新 role。

### 8.3 设置

- v1.3 **不新增** `collabPresets`/角色模型路由设置；旧 `reviewProvider/reviewModel/reviewPreset/reviewFullAccess/reviewSubagents` 保留并只服务 legacy review 入口；旧设置升级行为不变。
- 角色默认 preset 固定为内置（review/develop: dsh-stack→standard；research: standard）；未来 v1.4 再考虑 `collabRoleDefaults` 与可配置模型路由。
- 设置页可只显示角色说明或保持原样；不扩大 RPC 白名单（实现前 ADR 定）。

## 9. 兼容与迁移矩阵

| 场景 | v1.3 行为 |
|---|---|
| 旧 `collab_review` / `review/create` | 保留旧参数、旧回执、旧审查流程、旧 reviewFullAccess 权限策略、旧 review 指纹；走共享编排的 legacy review 分支 |
| 旧 `collab_delegate`（无 role） | 参数、权限、指纹、回执、目标标题/预设全部不变 |
| 旧任务无 role | 只读展示为 review 或有可信旧审查元数据；否则“未标角色”；权限重算=否；legacy review 仍按旧 review 守卫 |
| 旧 `审查：` 标题 | 不改名；回填走旧规则 |
| 旧 settings | 全部可读可写；新角色不读/不继承旧 review 安全设置 |
| 前端旧待核查 | 走旧 review 重试，不丢、不换新 requestId；不补算新 role |
| 新 spawn(role) | 新路径，role 必填，持久化 origin/权限快照；角色默认可被显式 accessMode/writeScopes 覆盖；同 requestId 跨入口共享幂等且不得升级权限 |
| 新 spawn(role=review) | 与 legacy review 区分：不继承 reviewFullAccess/danger-full-access；显式 write+合法范围可写，但仍受 write-safety 范围守卫 |
| 新 spawn(review) 与旧 review 同 requestId | 返回原回执且不升级权限；role/权限/路径改变 → conflict |
| 归档写任务重试 | 不自动恢复；需先取消归档 |
| 旧固定关系/归档门禁 | 不变 |

## 10. 安全与边界（已确认的软边界）

- 角色与权限分离后，`accessMode='write'`+scopes 是授权事实；角色不授予权限，也不剥夺显式授权。
- 现有 write-safety 强制的范围是 Host `write/edit`；shell/脚本/MCP/Godot 等写入路径不在完整强隔离范围，**不得**在 UI/文档/模型提示中宣传成完整沙箱。
- `reviewFullAccess` 的 danger-full-access 仅在旧审查分支；新 spawn（含 role=review）与 develop/research 默认使用宿主正常权限，不静默放宽。
- 不自动 commit/push；这是政策，不是技术强制。
- 角色政策由 runtime 的 task prompt 按**持久化角色/origin 快照**注入目标/来源；不得只依赖 UI 隐藏或模型自觉。review 的旧制定政策继续保留；spawn 可见时也必须注入协作政策，不能因为兼容别名被隐藏而丢失（检查 index.js 中 `REVIEW_POLICY` 可见性条件，覆盖 spawn 工具可见性）。
- 新 spawn 创建的只读角色目标保留可恢复 provenance；普通 `collab_delegate` 历史目标不可冒充插件创建目标；归档写目标不自动恢复。重启后按持久化 role/access/writeScopes 执行，不能依赖内存态。
- `write-safety.js` 的 legacy review 特判须按 origin/旧记录分流：legacy review 记录保持只读；新 spawn 记录按持久化 accessMode/writeScopes；不得让新 spawn 因 `taskKind=review` 被误强制只读，也不得让旧 review 因 origin 缺失被放宽权限。

## 11. 分阶段路线图

### M0：方案评审（当前）
- 本路线图（v0.8）已吸收同砚 GPT 与经纬上级对 v0.6/v0.7 的评审；待最终复签，用户确认前不改代码。
- 产出：确认版路线图、实现前 ADR 决策清单；确认前不改代码。

### M1 / P0：后端契约与共享生命周期（v1.3.0 前置）
1. 角色目录、标题函数、任务 role/origin 快照/旧任务规范化；不改历史标题。
2. 抽取 `collab_spawn`/`collab_review` 共用创建、幂等、预留、恢复、归档编排；review 专用（legacy）分支与权限策略保留；新 spawn 权限按持久化 accessMode/writeScopes；write-safety 按 origin 区分 legacy review 与新 spawn。
3. 增加 `collab_spawn` 工具 + 固定 `collab/spawn` RPC；保留 `review/create` 与 `collab_review` 兼容 alias；`collab_delegate` 参数/指纹/行为不变。
4. 角色 prompt/政策注入（spawn 可见性下不丢失、按持久化 role 重启后仍生效）；权限校验与 `write-safety` 接入；repoPath/accessMode/writeScopes 拒绝和校验规则。
5. 扩展 `collab_status`/任务投影、快照/详情数据；旧任务/旧设置/旧 pending 兼容。
6. 测试：角色/标题/规范化；三角色 × read/write 权限矩阵（含 review/research 显式 write、范围外拒绝、legacy review 不被放宽、new spawn 不继承 danger）；两级指纹/跨入口幂等/参数改变 conflict/失败重启续建；归档写不恢复；旧 review/delegate/任务/设置/标题回归；角色政策注入/重启/来源恢复；0.2.2 与 0.3.0 contract。
7. 交付门槛：全量测试；0.2.2/0.3.0 `host-rpc-acceptance`；两名独立同砚审查者分别审“契约/权限”与“生命周期/幂等”并有 APPROVE；修复后再进入 P1。

### M2 / P1：UI 与验收（v1.3.0）
1. “发起协作”角色选择、旧 review 入口兼容、三角色表单（含 review/research 显式 write override、repoPath/writeScopes）；显示警告但不阻止授权。
2. 任务详情/列表（origin/role/权限/preset/结果）、待核查请求（保留 origin/role/范围）、旧审查流程兼容。
3. 前端/UI 验收：三角色 read/write 路径 → 表单 → 发起 → 进度 → 结果；旧 review 路径；制作双宿主（0.2.2/0.3.0）UI/RPC smoke 或明确 UI 仅单宿主、后端双宿主（ADR 定）。
4. 文档/CHANGELOG/版本号；README 计数；发布 v1.3.0（tag/push）前做最终联合复审；**tag/push 另需用户独立发布授权**，方案确认不等于发布授权。

### M3 / P2：角色生态（v1.4，不阻塞 v1.3）
- 补齐内置 `verify`（验证）与 `docs`（文档）角色；`verify` 默认 read、报告实际运行证据；`docs` 默认 write 但仍需显式 repoPath/writeScopes；角色默认可覆盖，不当权限上限。
- 自定义角色：`custom.<slug>` 稳定 ID（符合 roleId 字符集）、label/prefix/默认 access/政策/默认 agentPreset/模型路由；设置页可增删改、预览标题、校验冲突；删除为软删除，旧任务保留快照；禁止重定义内置 ID、禁止脚本/任意代码、不得绕开显式权限校验。
- v1.4 分两个可独立审查/发布的子门：**v1.4a**：verify/docs + 只读展示型 `collab_delegate.roleTag` + UI/权限矩阵；**v1.4b**：自定义 `custom.<slug>` 角色 + 同砚 spawn 角色模型路由。不要把两项合成一个大不可逆门。
- 角色模型路由（v1.4b）：只作用于 `collab_spawn`；角色 profile/显式 `modelRoute` 解析优先级、routePool/fallback、effort/preset 最终值校验与可见失败；不把 `reasoningEffort/routePool/fallback` 伪装成当前严格 Session API 字段；不改 roleSessions 既有 ensure/确认/更新语义；不改 legacy review 的 `review*`；详见 §16.3。
- `collab_delegate` 可选 **`roleTag`**（v1.4a；不是 `role`/collabRoleId）：只做展示/对账；不改权限/目标标题/preset/模型/旧无 tag 指纹；不隐式注入政策；经纬使用 `jingwei:<roleId>` 且须 capability-gate；详见 §16.4。
- 设置/UI：角色管理（内置+自定义）、模型路由；所有角色保留显式 accessMode/writeScopes 覆盖；`suggestedWriteScopes` 只预填、不自动授权；不新增第二套权限上限。
- 验收：角色 CRUD/迁移/旧快照；模型路由解析与失败回退；verify/docs 权限矩阵；delegate 带/不带 roleTag 的兼容与指纹；旧 roleSessions 严格字段兼容；不做 Scheduler/队列改动。

### M4 / P3：经纬插件联动（v1.5，不阻塞 v1.3/v1.4 核心）
- 经纬现状已经通过 `sessionCollab.sessionApi.roleSessions.ensure/restore`、`sessionCollab.tools.delegate`、`sessionApi.taskEvents.replay` 与同砚协作（现有 adapter 还调用 runtime `sessionCollab.getTask`，但它不在 `describeSessionApi` 公开契约内）；经纬拥有 `workflowPresetId`、`role.id`（architect/implementer/tester/reviewer 等）、plan DAG、节点状态、gates、串行 Worker 队列和冻结角色快照；同砚拥有 session/task、权限、创建/恢复、标题/展示元数据、角色标签。`roleSessions` 入参/snapshot 严格、roleId 全局唯一、`taskEvents.replay` 用全局 seq；这些是 v1.5 ADR 的硬约束。
- v1.5 只做**加法桥接**，不复制调度器、不在同砚重建 DAG、不改经纬 roleId：
  1) 展示元数据/标题：以独立、可选、能力协商的 display metadata（或版本化字段）传入新角色会话的 label/titlePrefix；不修改现有严格 role snapshot；旧会话/旧标题不改；restore 不使用同砚角色默认重配。
  2) 经纬 dispatch 继续调用 `delegate`，只传可选 `roleTag: 'jingwei:' + profile.id`（非 `role`/collabRoleId），须能力协商后才发送；权限始终用经纬 profile 的显式 accessMode/writeScopes，不因同砚角色/tag改变。
  3) 模型：v1.5 只用当前 Session API 的 `preset/provider/model`（经纬 `presetId`→`preset` 单向映射）；reasoningEffort/routePool/fallback 留在同砚 spawn 路由，不跨 API；经纬 snapshot 权威，同砚不补空/不覆盖；不改经纬 plan snapshot；未来扩展需版本化。
  4) 任务读取/事件：`getTask` 不能当未声明的稳定 API；v1.5 必须提供版本化、只读安全投影的公开任务读取（含最终 artifacts/checks 明细）；delegate 回执和计数型 `taskEvents.replay` 不足以取最终结果（除非先把有界/脱敏/版本化 artifacts/checks 纳入事件契约并测试）；replay 使用全局 seq cursor，经纬按来源持久化，`taskId` 只过滤不降级 cursor；经纬 gates/审批/队列仍唯一。
  5) 角色会话/兼容：`roleSessions` 以全局 roleId 为键，必须先确认/强制经纬 role.id 跨 workflow/workspace 唯一或引入稳定映射 key；旧服务严格拒绝未知字段，必须按能力协商省略新字段；旧 adapter/旧快照/旧指纹/旧 restore 必须通过；跨包测试覆盖 ensure/restore/delegate/tag/replay/游标/roleId 冲突/模型优先级/权限/两宿主，详见 §17。
- 工作分工：v1.5 只做经纬→同砚的角色/显示/快照/任务层对接；同砚→经纬主动发起计划列为 M5 探索，不在 v1.5 承诺。

### M5：远景探索（不承诺版本）
- 同砚角色/会话主动调用经纬 `jingwei_start` 发起复杂 DAG 编排，并把任务关联到同砚角色/会话（需避免重复调度、回环与权限歧义）。
- 共享角色 profile 的导入/导出、工作流模板与同砚角色预设的双向映射。
- 更细的执行层隔离：shell/脚本/MCP 强边界、角色级审批/配额/审计；不把当前软边界伪装为完整沙箱。

## 12. 验收标准（v1.3 最小）

1. `accessMode='read'` + 非空 writeScopes 拒绝；`accessMode='write'` 缺显式绝对 repoPath 或空/非法范围（绝对、`..`、`.`、越界）在创建会话前拒绝；**所有角色**（含 review/research）显式 write+合法范围可创建并受范围守卫；develop 默认 write、无范围拒绝；角色不提升宿主权限。
2. legacy review 与新 spawn 分流：旧 `collab_review`/`review/create` 记录保留旧只读与旧 reviewFullAccess；新 `collab_spawn`（含 role=review）不继承 danger-full-access；write-safety 对两者按 origin/持久化 accessMode 执行；旧任务/旧设置/旧标题/旧 pending 不重算权限、不改标题。
3. 同 requestId 跨 `collab_review`/`review/create`↔`spawn(review)`、重复请求、创建后/派发后未存回执、重启：最多一个会话/一个任务；已有回执不升级权限；改角色意图/路径/accessMode/writeScopes 确定性冲突，origin 只作 provenance 不参与同键相等性；delivery-unknown 不重放；旧指纹仍有效。
4. 归档只读目标恢复有 provenance；归档写任务（含 develop）在重复回执/派发/恢复三路不自动取消归档；普通 delegate 不冒充同砚创建来源；运行中/结果未消费目标不归档。
5. 角色政策注入按持久化 role/origin 生效（重启后仍生效，spawn 可见性不因兼容别名隐藏而丢失）；任务详情/快照/状态展示 origin、role、有效权限、preset；新 UI 所有角色可显式 read/write+范围，警告不阻止授权。
6. 旧 review 工具/RPC、delegate 读写与旧任务/设置/标题/前端 pending 回归可用；同目标串行、不同目标并行不变；不新增锁/工作流。
7. 在 DSH 0.2.2-rc.5 与 0.3.0-rc.5 宿主契约下回归；运行完整测试与新增故障恢复/UI 测试；双宿主后端必须通过，UI/RPC smoke 范围按 P1 ADR 明确；无 OOM/启动回归。

## 13. 同砚协作与审查计划

- **用同砚协作开发**：在 P0 完成前先用现有 `collab_delegate`（显式 `accessMode`/`writeScopes`）给不同会话派互不重叠的写任务；P0 后优先用 `collab_spawn(collabRoleId='develop')` 做 P1 及后续。每条任务写清预期写范围/验收标准；同一文件/目录不要并发写；来源（lead）负责集成、跑测试和最终 diff。
- **独立阶段审查**：每个阶段完成后派至少两路只读审查：
  - 契约/权限审查（role/default/overrides/旧数据/写范围/安全边界）；
  - 生命周期/幂等/归档/UI 审查（共享创建/恢复/front-end pending）；
  - 采用“修改→复审→APPROVE”循环，最多收敛数轮；不允许审查者递归创建审查者。
- **上级同步**：路线图及每个里程碑结论同步给经纬开发对话 `session-85e0f545...`；其方向与用户决策优先。
- **用户确认门**：本轮方案需用户点头；之后按 M1→M2 推进，不再逐项询问，阶段结束用简短证据报告；最终 v1.3.0 发布前做完整验收。

## 14. 已确认决策与实现前内部 ADR（不再重问用户已确认项）

已确认、不再作为待拍板问题：角色只做默认、不作为硬权限上限；任意角色显式 write+合法范围可写；软边界接受；旧 reviewFullAccess 不扩散；develop 默认 dsh-stack、缺失退 standard；research 默认 standard；首期三种角色；`collab_delegate` 接口不变；v1.3 不做自定义角色/角色模型路由/verify/docs/历史标题迁移。

P0 前须落一份 ADR（实现细节，不再让用户重选产品方向）：
1. **legacy/new 权限分界**：`origin`/`taskKind`/`role`/`accessMode` 的优先级与校验；legacy `collab_review`/`review/create` 保留 reviewFullAccess；`collab_spawn`（含 review）按持久化 accessMode/writeScopes、不继承 danger；`write-safety.js` review 特判的具体改法与回归测试。
2. **两级幂等与兼容**：review 请求预约与 store 任务指纹的共享/兼容边界；旧 review 与旧 delegate 指纹保持；跨入口返回原回执不升级权限、变更输入确定性冲突；失败重启续建与旧 pending 处理。
3. **repoPath/权限输入**：read 推断规则、所有 write 显式绝对 repoPath、writeScopes 规范化算法复用点（`normalizeAccessControl`/`normalizeWriteAccess`）。
4. **共享实现接口**：`collab/spawn`（固定名）+ `review/create` alias 的 RPC/工具签名；共享创建编排与 review legacy 分支的边界；runtime dispatch/recovery/policy 注入/来源 provenance 与 `index.js` 可见性门槛的改法；不复制状态机/队列。
5. **展示/验收范围**：旧任务无 role 展示 fallback（`taskKind=review`/可信旧审查元数据→review，否则未标角色）；双宿主 UI/RPC smoke 范围；发布前 tag/push 的独立用户授权（不在本路线图批准内自动获得）。
6. **v1.4 角色生态 ADR**：自定义角色 schema/命名空间/软删除/快照；`verify`/`docs` 默认值与政策；`suggestedWriteScopes` 只 UI 预填，不自动授权；角色模型路由仅作用于 `collab_spawn`、解析优先级/回退/验证/最终快照、reasoningEffort 是否支持与失败行为，且不伪装成严格 Session API 快照字段；`collab_delegate.roleTag`（非 `role`）命名空间/指纹/仅展示不注入政策；v1.4a/v1.4b 子门与旧任务回退。
7. **v1.5 经纬对接 ADR**：必须有版本化、只读安全投影的公开任务读取（包含最终 summary/changedFiles/openIssues/artifacts/checks）作为经纬门禁和验收的来源；delegate 回执（无 result）和仅计数的 replay 不足，除非事件契约本身版本化携带完整有界 artifacts/checks；`taskEvents.replay` 的全局 seq cursor 与 `taskId` 过滤规则；`roleSessions` 严格 schema 下 display metadata/title 的能力协商/版本化（不污染权限/模型快照）、旧 restore/指纹兼容；`presetId`→`preset` 单向映射、provider/model 的权威/不补空、reasoningEffort/routePool/fallback 不跨未版本化 API；经纬 `role.id` 全局唯一或稳定 key 映射；`delegate`/roleTag/旧 schema `additionalProperties:false` 的 capability-gate；`externalRef` 是否纳入及旧指纹；跨包测试、双宿主、版本与发布顺序。

结论：上述产品决策已固定，ADR 只回答“怎么实现”；若 ADR 发现与用户决定冲突，先回报用户，不自行重开方向。

## 15. 参考的评审来源

- 同砚 GPT 方案评审（v0.1/v0.2 → v0.3 收敛）：角色分离、共享生命周期、幂等/恢复、权限软边界、标题与旧数据兼容、分阶段要求。
- 经纬上级会话 `session-85e0f545-176f-4f08-a8f7-3248e73537c0`：首期三角色、`collab_spawn` 复用 review create 生命周期、delegate 不改接口、前缀只做展示层、安全边界与暂不做项。
- 用户 2026-12-25 确认：角色只做默认、任务显式 `accessMode`/`writeScopes` 决定权限；接受软边界；develop 默认 dsh-stack，缺失退 standard；首期三角色、delegate 不改；目标是以同砚协作开发为基础并持续迭代到最终交付。
- v0.4 复审：同砚 GPT 指出需修 read 语义、legacy/new review 权限分界、§14 重开用户确认、两级幂等/政策注入/恢复边界；经纬上级指出需在 §1/§4/§6/§7/§10 补 legacy review 与新 spawn 的隔离、显式 repoPath、权限矩阵验收、固定 `collab/spawn` 名、发布 gate。v0.5 已整合。
- v0.6 扩展：纳入用户要求的更长路线——verify/docs、自定义角色、角色模型路由、`collab_delegate` role 标签和经纬插件对接；参考经纬现有 `role-presets/index.js`、`adapter.js`、`role-sessions.js` 实际接口。
- 2026-12-25 用户追加方向：路线图想更远；把自定义角色、角色模型路由、verify、docs、`collab_delegate` role 标签等做进去，并和经纬插件对接上。v0.6 已覆盖。
- v0.6 复审：同砚 GPT 指出跨入口幂等不能把 origin 混入输入指纹、`defaultWriteScopes` 不能自动授权、`role` 命名歧义、严格 roleSessions 字段与模型应用/生命周期、roleId 全局唯一、getTask 非公开、capability-gate 等；经纬上级指出 getTask/角色快照/模型字段/显式模型输入/默认写范围/全局 seq cursor/roleSession 键/阶段子门等问题。v0.7 已按上述修订。
- v0.7 复审：上级 APPROVE；同砚 GPT 只剩两项 CHANGES——新 spawn(review) 不能沿用 legacy 审查预设/模型 UI（§8.1 与 §16.3 冲突），以及回执+计数型 replay 不足以取回最终 artifacts/checks（§17.2）。v0.8 已修正这两项，并本文件即将重命名为 v0.8。

## 16. v1.4 角色生态详细设计

### 16.1 内置角色扩充

| roleId | 展示名 | 前缀 | 默认 accessMode | 默认 agent preset | 默认政策 |
|---|---|---|---|---|---|
| `verify` | 验证 | `同砚·验证：` | read | standard | 运行实际检查/测试、报告命令/退出码/失败证据；不改代码，若需修改测试用显式 write+范围或 develop |
| `docs` | 文档 | `同砚·文档：` | write | standard | 只改文档；默认 write 但必须显式 repoPath + 非空范围（`writeScopes` 建议文档路径），不自动 commit/push |

与 v1.3 一样：角色只给默认值和政策，任务显式 `accessMode`/`writeScopes` 最终决定；`verify`/`docs` 也可显式覆盖（如 verify 写测试需显式范围）。角色不能提升宿主权限，不继承旧 reviewFullAccess/danger。`docs` 不存在权限豁免，`write` 仍要求绝对 repoPath。

### 16.2 自定义角色

- 角色配置存储：profile/本地设置中 `collabRoles`（或 ADR 定名），与宿主 `agentPresets` 分开；每项为数据（无代码）。
- 最小 schema（借鉴经纬角色 profile 字段）：
  - `id`：`custom.<slug>`，slug 满足 `[a-z0-9][a-z0-9_.-]*`，不许覆盖 `review/develop/research/verify/docs` 及保留词；`custom.` 命名空间避免和经纬 `roleId`（如 architect/implementer/tester/reviewer）冲突。
  - `name/label`、`titlePrefix`（默认 `同砚·<label>：`，可配置但必须含前缀且长度受限）、`defaultAccessMode`、`repoPath` 默认策略（可空，write 仍需任务显式绝对路径）、`suggestedWriteScopes`（**只作 UI 预填草案，不自动授权**；任务必须显式确认并把 accessMode/repoPath/writeScopes 写入 request/task/指纹/快照，未确认即拒绝 write）。
  - `defaultAgentPreset`、`modelRoute`（仅用于 v1.4 `collab_spawn`；`provider/model/reasoningEffort/routePool/fallback`，见 §16.3）；`systemPrompt`/`rules`（可选角色政策片段）；`enabled`。这些扩展不得伪装成当前严格 `roleSessions`/Session API 快照字段。
  - 不包含：任意 JS/命令/钩子/外部调用；不能改变宿主权限模式；不能绕开 `active`/`writeScopes` 校验。
- 创建/编辑：UI 可增删改、预览生成标题；写策略/提示词做长度和字符校验；保存前做 provider/model/preset 可解析性检查（不可用可保存但标注不可用并在使用时失败/按同角色 fallback，ADR 定）。`suggestedWriteScopes` 不能作为任务有效范围；有效权限以任务持久化值为准。
- 删除：软删除并保留历史快照；旧任务仍显示当时 roleLabel/prefix；删除后不能用于新 spawn；不允许复用同 ID 重新创建（或要求显式恢复/新版本；ADR 定）。
- 冲突：同名/相似 ID、标题前缀清理、角色政策与宿主系统提示冲突时，宿主安全规则/显式任务权限优先；自定义角色不得把 `read` 任务改成可写。
- 经纬现有角色（architect/implementer/tester/reviewer/release-manager 等）不自动变同砚内置；可通过 v1.5 的映射/导入使用，经纬仍是自己 workflow roleId 的权威。

### 16.3 角色级模型路由

- **适用范围**：v1.4 的角色模型路由只作用于 **`collab_spawn` 新会话**（角色 profile 的 `modelRoute` + 本次显式 `modelRoute`）；新 spawn(review) 在 v1.3 用 dsh-stack（缺失退 standard）+ 宿主默认模型，v1.4 才按角色 modelRoute 解析，**绝不读取/提交 legacy `reviewProvider/reviewModel/reviewPreset/routePool`**；legacy review 的旧设置仍只服务 legacy review 入口。不改变经纬 `roleSessions` 已有的模型/配置语义。`collab_delegate` 不接收模型字段、roleTag 不改模型。
- **当前 API 事实**：Session API 的 `ROLE_SNAPSHOT_FIELDS` 严格为 `preset/provider/model/systemPrompt/rules/skills/repoPath/accessMode/writeScopes`；`normalizeRoleSnapshot` 拒绝 `roleLabel/titlePrefix/collabRole/reasoningEffort/routePool/fallback`。`role-sessions.js` 的 `applyRoleModel` 只应用 provider/model（reasoningEffort 取当前/默认），无 routePool/fallback 解析。因此 v1.4 的 routePool/fallback/reasoningEffort 只在**同砚 spawn 自己的解析层与 final snapshot** 实现；不把它们伪装成现有 roleSessions 快照字段。若要跨 Session API 传递，须升级版本/能力协商并另写 ADR/合同测试。
- **解析优先级（spawn）**：1) `collab_spawn.modelRoute` 显式字段（若支持且通过校验）；2) 角色 profile `modelRoute` 默认；3) 宿主默认/当前模型。旧 review 的旧设置只在 legacy review 分支；legacy review 与 spawn 不共享模型默认。最终解析后的 provider/model/effort/preset 写入任务/会话快照并用于本次创建，不能只记意图。
- **失败回退**：只能在角色 routePool/fallback 的同角色候选中顺序尝试；候选须经宿主模型目录/`resolveCallConfig` 校验，全部不可用时**创建失败并返回可见错误**，不得静默切到无关模型。验证实际生效值（如 model select 后读取 current）。
- **生命周期**：spawn 会话的模型在创建时冻结，角色 profile 修改不回溯已有 spawn 任务；但 `roleSessions.ensure` 现有“配置指纹变化会更新同一 roleId 记录/模型”的行为保持不变，v1.4 不改它、不声称既有经纬角色会话只受新会话影响。v1.5 若要扩展 经纬模型的 reasoning/route 字段，必须走版本化 Session API 并单独 ADR。
- **设置/UI**：角色编辑器可选择默认 provider/model/effort/fallback；显示解析后的实际值；`review*` 旧字段照旧且仅 legacy review。测试解析优先级、fallback/失败、最终快照、legacy review 回归、经纬 roleSessions 不回归、权限不受模型路由影响、双宿主 contract。

### 16.4 `collab_delegate` 可选 `roleTag`（v1.4）

- 字段名固定为 **`roleTag`**（不是 `role`、不是 collabRoleId）；可选、不透明标签，格式建议 `system:id`（如 `jingwei:architect`、`tongyan:review`），具体字符/长度上限 ADR。仅用于展示/归属/对账；不改变：
  - `accessMode`/`writeScopes`/权限；
  - 目标会话标题、宿主 agent preset、provider/model、角色配置；
  - 旧 requestId 指纹：不传 `roleTag` 的旧 delegate 请求指纹/行为逐字不变；带 tag 的新请求纳入新指纹/冲突规则（同 requestId 改 tag 按 ADR 拒绝或视为不同请求，不能改已有目标）。
- 不向目标隐式注入同砚角色政策/提示词（调用者已有 task 文本是权威；经纬已有自己的 systemPrompt/rules）；若匹配已知角色只显示 label/默认说明。若未来需要 roleTag 触发政策注入，必须另设显式参数与 ADR，不给 delegate 隐式改提示。
- 经纬调用：`adapter.prepareNodeDispatch` 写 `roleTag: 'jingwei:' + profile.id`（不传 `profile.id` 裸值到 `role`），且仅在检测到同砚支持该可选字段时传（capability-gate；旧 DSH schema `additionalProperties:false` 时完全省略）。经纬仍传 accessMode/writeScopes 和完整任务；旧经纬不传 tag 完全兼容。
- 任务快照保存 `roleTag`/展示标签；旧任务无 tag 显示未标角色；不改旧标题/旧指纹/旧权限。
- 验收：不带 tag 的 delegate 全部旧测试/指纹回归；带 tag 不改权限/标题/预设/模型；同键改 tag 规则冲突（ADR）；旧 schema 下经纬 adapter 不发送新字段；带 tag 的新旧 DSH 双宿主回归。

### 16.5 v1.4 验收与发布门

- 角色 CRUD、旧任务/旧设置、模型路由、自定义角色校验/删除、delegate role 标签、verify/docs 角色矩阵、UI/设置编辑、双宿主 contract；旧 review/delegate/task/settings 不回归。
- 独立同砚审查：角色/权限/安全边界一路；模型路由/兼容/UI 一路；至少 APPROVE 后进入 v1.4 发布门；tag/push 仍需要用户明确授权。

## 17. v1.5 经纬插件对接详细设计

### 17.1 现有事实（不可破坏）

- 经纬已有 `workflowPresetId`、`role.id`（Router + Worker roles，如 architect/implementer/tester/reviewer/release-manager）、plan DAG、节点输入/输出/门禁、角色冻结快照、全局串行 Worker 队列；Router 只读。
- 经纬已通过同砚 `sessionCollab.sessionApi.roleSessions.ensure/restore({roleId, config/snapshot, sessionId?})`、`sessionCollab.tools.delegate({targetSessionId, repoPath, task, acceptance, requestId, accessMode, writeScopes})`、`sessionApi.taskEvents.replay({after, limit})` 协作；另外现有 adapter 还调用了 `sessionCollab.getTask`，但 `getTask` 目前是 runtime/service 方法，**没有进入 `describeSessionApi()` 的公开契约**，v1.5 不能把它当稳定新跨包 API。
- `roleSessions` 的入参和 role snapshot 都是严格 schema：`ROLE_SNAPSHOT_FIELDS` 只接受 `preset/provider/model/systemPrompt/rules/skills/repoPath/accessMode/writeScopes`；`roleLabel/titlePrefix/collabRole/reasoningEffort/routePool/fallback` 目前都被拒绝。`applyRoleModel` 只应用 provider/model，且 `roleSessions.ensure` 在配置指纹变化时会更新同一 roleId 记录/模型，不能假设既有 roleSession 永远不更新。
- `taskEvents.replay` 的 `nextCursor` 按全局 seq 语义；带 `taskId` 过滤也不能让各节点按自己的局部游标消费。`roleSessions` 以全局 roleId 为唯一键（`roleId`→session）；跨 workflowPreset/workspace 复用相同外部 role.id 可能改写/冲突同一记录。
- `getTask`/任务快照只允许返回安全投影（不含敏感值/内部实现对象）；公开读取和跨包游标规则必须在 §17.2/ADR 固定。
- 经纬角色 profile 现有字段：`id/name/presetId/provider/model/systemPrompt/rules/skills/accessMode/writeScopes/maxConcurrency/enabled`；`toRoleSnapshot()` 传给同砚的 roleSessions.ensure 包含 preset/provider/model/systemPrompt/rules/skills/repoPath/accessMode/writeScopes。
- 同砚 `roleSessions` 已支持 roleId→session 的 ensure/create/restore/get/list、配置快照/指纹、model 应用（`applyRoleModel`）、模型选择校验、归档恢复、workspace/repo 位置校验、退役会话记录；经纬是它的主要消费者。
- 结论：不要复制经纬调度器/角色表，也不要让同砚角色默认覆盖经纬已冻结的权限/模型/提示词。

### 17.2 桥接目标与接口

1. **角色展示/标题**：不把 `roleLabel/titlePrefix/collabRole` 伪装成现有 role snapshot 字段（当前严格 schema 会拒绝）。v1.5 ADR 二选一：推荐用**独立、可选、能力协商的 display metadata**（不进入权限/模型 snapshot），或新增版本化可选字段；旧服务不发送/不解析。仅对新建角色会话按 `同砚·<label>：` 命名；旧 roleSession 标题不改；`restore` 只用持久化配置/快照，不能用同砚角色默认重新配置已有经纬会话。经纬 `role.id` 保持原值。
2. **权限**：经纬传给 delegate 的 `accessMode/writeScopes` 保持权威；同砚角色默认、同砚 `roleTag` 不得放宽、缩小或重算；`roleTag:'jingwei:'+profile.id` 只做展示/对账。Router 永远 read-only；新传字段不得让旧 schema 拒绝（见 §7）。
3. **模型/预设**：v1.5 只使用现有 Session API 的 `preset/provider/model`；经纬 `presetId` 映射到 Session API `preset` 是单向固定映射，不能两套名混用。`reasoningEffort/routePool/fallback` 目前不在 roleSessions snapshot 中，v1.5 不跨 API 传递，保留为同砚 spawn 的角色路由能力（§16.3）；经纬 snapshot 的 present 值就是权威，同砚角色默认不补空、不覆盖；经纬空模型按现有行为不应用，不能隐式使用同砚角色路由。实际值记录在任务/会话快照，不改写经纬 plan snapshot。未来要扩展需版本化 Session API、双方测试和 ADR。
4. **角色/任务关联**：经纬 delegate 只传可选 `roleTag: 'jingwei:' + profile.id`（不传 `role`/`collabRoleId`）；同砚任务快照显示 `roleTag`/label。可选 `externalRef`（plan/node/roleId/attempt）仅在 ADR 规定后加，且不得改旧指纹/旧请求；不阻塞 v1.5。
5. **任务读取/事件/游标**：`getTask` 目前非 `describeSessionApi` 公开契约，delegate 回执也不含最终 result，当前 `taskEvents.replay` 的 completed 事件只有 artifact/check 数量，**三者都不能替代最终 artifacts/checks 明细**。v1.5 必须提供版本化、只读、安全投影的公开任务读取（如 `sessionApi.tasks.get`，ADR 固定名/字段），返回最终 `summary/changedFiles/openIssues/artifacts/checks/status/role 元数据` 且经过敏感信息投影；经纬验收和门禁只走该公开读取（或若选 replay 扩展，必须先把有界、脱敏、版本化的最终 artifacts/checks 塞进事件契约并通过双方兼容测试，否则不得作为回执+replay 的替代）。`taskEvents.replay` 只负责增量通知/全局 cursor：`nextCursor` 用全局 seq，经纬按来源持久化；`taskId` 过滤只过滤事件、不降级 cursor；缺口/重载/迟到结果按现有规则处理，不能跳过；不依赖内部完整 task 行。
6. **roleSession 身份/复用**：`roleSessions` 以全局 roleId 为键；v1.5 先确认/强制经纬 `role.id` 在各 workflowPreset、workspace 间全局唯一，或在 adapter 引入稳定 session key 映射（不改外部 `role.id`），不能跨工作流改写同一记录。`ensure` 的现有配置指纹/模型更新语义保持；新 display metadata 不改动权限/模型指纹语义；旧 restore/旧快照兼容。
7. **能力协商与旧版本**：旧服务对未知字段严格拒绝（`roleSessions` 入参/snapshot、delegate schema `additionalProperties:false`）；v1.5 必须按 `describeSessionApi`/`snapshotFields` 或最低 API 版本协商，旧服务完全不发新字段（`roleTag`/display metadata 都省略），并有降级路径；不要求旧经纬 adapter 升级或旧同砚服务接受新字段。若升 Session API version，双方兼容矩阵/双宿主测试必须通过。
8. **产物/门禁**：经纬读取同砚 progress/finish 的 artifacts/checks（经公开任务读取或 replay）；经纬 gates、审批、rework 仍只由其 UI/主会话控制；同砚不自动通过门禁、不伪造检查，也不修改经纬 plan/node 状态；经纬仍是 DAG/门禁/审批/串行 Worker 队列唯一所有者。

### 17.3 验收与协同开发

- 跨包合同测试：在隔离 DSH_HOME/profile 同时加载两插件；验证 `roleSessions.ensure/restore`、`delegate`（带/不带 roleTag）、`taskEvents.replay`（按 taskId 过滤并用全局 seq cursor）、**公开安全任务读取能取回最终 artifacts/checks 明细**；旧 role snapshot、旧任务、旧 requestId、旧 pending 不回归；若采用 replay 扩展，测试有界/脱敏/版本化最终结果。
- 能力协商测试：旧同砚服务/旧经纬 adapter 不发送/不接受新字段；新经纬 adapter 仅在 `describeSessionApi`/`snapshotFields` 声明时发送 roleTag/display metadata；未知字段不被旧严格 schema 拒绝；缺失能力有降级。
- 角色/权限边界测试：经纬传入的 read/写范围不被同砚角色默认改变；roleTag 不升级权限/模型/标题；Router 只读；无写范围的 worker 拒绝；`reviewFullAccess` 不影响经纬；同名/冲突 workrole roleId 的行为验证。
- 模型路由测试：经纬快照 preset/provider/model 优先；同砚角色路由不补空、不覆盖；新 Session API 扩展（若未来支持）才测 reasoning/route；模型不可用错误可见；roleSessions 现有 ensure/配置更新语义不回归。
- 游标/恢复测试：全局 seq + taskId 过滤不跳事件；经纬按来源保存全局 cursor；重启/迟到结果/游标缺口/delivery-unknown/roleSession restore/delegate retry 不互相触发盲目重派；同目标串行、不同目标并行保持。
- UI/命名测试：新 roleSession 的 display/title（若支持）只影响新会话，旧标题不动，roleTag 在两侧显示一致；经纬 plan UI/任务详情仍正常。
- 版本顺序：v1.4 先落角色生态（同砚），并按子门（verify/docs + 只读 roleTag；custom roles + model routing）分别审查；v1.5 再做经纬 bridge（经纬可选字段 + 适配器/测试）；两仓库分别提交审查、双宿主跨包联调通过后各自发布；不强制同步发版。
- 所有跨包改动需独立同砚审查，参考经纬既有测试（role-presets/adapter/runtime/client/domain）并避免破坏其已有契约；实现前先核对经纬 `role.id` 全局唯一性和 adapter 的 capability 检查路径。

### 17.4 远期（v1.6+/M5 候选，不在 v1.5 承诺）

- 同砚角色/会话调用经纬 `jingwei_start` 发起复杂 DAG 计划，并把 task/session 与 plan/node 关联；需解决权限归属、回环、重复调度、计划审批与取消。
- 共享角色 profile 导入/导出和版本化目录；角色模板双向映射。
- 执行层强隔离/审批/配额/审计（shell/MCP 等全路径）；与当前软边界分开立项。
