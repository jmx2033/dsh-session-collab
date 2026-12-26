# ADR 0002：同砚 v1.5 公开对接合同（只读任务读取与能力协商）

- 状态：已实施
- 日期：2026-12-26
- 范围：`D:\dsh-plugins\dsh-session-collab` 提供的 v1.5 同砚侧公开合同；不改 `D:\dsh-plugins\dsh-jingwei` 仓库，不改调度器/DAG/role.id
- 依据：[`../collab-role-roadmap-v0.8.md`](../collab-role-roadmap-v0.8.md) §17

## 背景

经纬等编排层已通过 `sessionCollab.sessionApi` 使用 `roleSessions.ensure/restore`、`tools.delegate` 与 `taskEvents.replay`。原 adapter 还读取未出现在 `describeSessionApi()` 的 `sessionCollab.getTask`；delegate 回执不含最终结果，`taskEvents.replay` 的完成事件只计数，不足以取得门禁所需的 `artifacts/checks` 明细。同时，`roleSessions` 的严格快照字段、旧任务/旧请求指纹与旧服务必须继续保持兼容。

## 决定

### 1. 版本化公开任务读取

- 新增 `sessionApi.tasks.get({ taskId })`，独立版本常量 `TASK_READ_API_VERSION = 1`；在 `describeSessionApi().tasks` 声明。
- 返回**只读安全投影**：任务身份与状态、来源/目标、`repoPath`、规范化 `accessMode/writeScopes`、角色展示字段（`collabRoleId/roleLabel/titlePrefix/roleTag/agentPresetId/modelRoute`）、时间戳，以及最终 `result.summary/changedFiles/openIssues/artifacts/checks`（含 `lateResult/recordedAs`）。
- 不返回 `rolePolicy`、内部事件、审查元数据或系统消息；`rolePolicy` 与任务提示词不因公开读取泄露。
- 任务不存在返回 `null`；`taskId` 为空或非法时抛 `TypeError`。`tasks.get` 与 `taskEvents.replay` 的全局 seq 游标语义相互独立，replay 合同不变。
- `artifacts/checks` 复用现有严格归一化；返回结果只含声明字段。

### 2. `roleSessions` display metadata（能力协商）

- `describeSessionApi().roleSessions.displayMetadata = { version: 1, optional: true, fields: ['roleLabel','titlePrefix'] }`。
- `roleSessions.ensure/create` 接受可选**顶层** `display` 对象；只允许 `roleLabel`（纯文本 ≤64）与可选 `titlePrefix`（`同砚·…：` ≤64，缺省由 label 推导）。
- `display` **不属于** `ROLE_SNAPSHOT_FIELDS`、`config`、配置指纹或 restore 输入；旧记录无 display 时形状不变。
- 只在新建记录或结构滚动产生的新会话上设置标题；同一 roleId 已存在时更新请求的 display 被忽略，不重命名旧会话。标题设置失败记 warning，不使已创建的角色记录失败。
- 调用方必须检查 `displayMetadata` 能力后才发送 `display`；旧服务对顶层未知字段严格拒绝。同砚当前服务对旧形态调用（不带 `display`）行为逐字不变。

### 3. `delegateRoleTag` 能力

- `describeSessionApi().delegateRoleTag = { version: 1, optional: true, field: 'roleTag' }`，语义仍为 v1.4a 的展示/审计标签，不改变权限、标题、预设、模型或提示词。
- 调用方只在能力存在时发送 `roleTag`；v1.4a 之后同砚的 delegate schema/指纹行为不变。`roleTag` 不是 `collabRoleId`，也不是 `roleSessions.roleId`。

### 4. 模型与身份边界

- `roleSessions` 继续只使用 `preset/provider/model`；`reasoningEffort/routePool/fallback` 不通过 v1.5 Session API 传递，仍只属于 `collab_spawn` 的角色路由。
- `roleSessions` 继续以全局 `roleId` 为键；同砚不引入经纬 `role.id` 映射。跨 workflow/workspace 的 role.id 唯一性或稳定映射由经纬自身实现并验证；同砚不合并/覆盖同名记录。
- 外部引用（plan/node/attempt）不进入 v1.5 合同；需要时另立版本化字段与 ADR。

### 5. 旧版本与失败路径

- 旧调用方不发送新字段时，roleSessions/delegate/taskEvents 的请求、回执、快照、指纹与重启恢复保持原语义。
- 新调用方必须能力协商：无 `displayMetadata` 不发 `display`，无 `delegateRoleTag` 不发 `roleTag`；无 `tasks.get` 时由调用方自行使用旧可用接口（同砚本仓库不依赖该回退）。
- display 的非法输入在校验阶段拒绝；任务读取对损坏结果 fail-closed，不返回未经归一化的原始结果。
- 本 ADR 不修改经纬仓库；adapter/runtime 与跨包测试由经纬负责方按其发布流程同步。

## 验收

- `test/public-task-read.test.mjs`：安全投影、结果 artifacts/checks 明细、排除内部字段、能力声明。
- `test/role-sessions.test.mjs`：display 标题、新会话限制、旧会话不改、回执/持久化、不进入快照与指纹、非法 display 拒绝。
- `test/host-rpc-acceptance.mjs`：真实宿主 `sessionApi.tasks.get`、能力声明与任务结果读取，以及原有插件加载/路由验收。
- `test/review.test.mjs` / `test/runtime.test.mjs` 等既有回归保护 v1.4b 的 roleTag/角色路由/严格 RPC 边界。
