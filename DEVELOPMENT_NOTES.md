# 同砚插件开发注意事项（面向维护者）

本文件记录**从真实事故和用户体感中换来的硬规则**，按「改代码/发版前必须看」的顺序排列。不是路线图，也不是 changelog。

## 1. 以用户体感排期，不以内部架构进度排期

- v1.9.0–v1.12.0 四期架构收敛（状态单一事实源、授权投影、软删除、事件日志独立）在代码一致性与崩溃恢复上有价值，但**绝大多数对日常使用无感**。真正改善体验的只有：Peer Chat 跨 cwd/离线唤醒、手动切模型后仍能显式回传、角色模型路由表单内联到对应角色下。
- 继续开发时：**先问「用户哪一步变顺了」**，再决定做什么；不要按自己列好的分期把版本往前推。
- 多个小修/UI 修正攒成一批交付，尽量减少用户重载/重启 DSH 的次数（一次重启代价很高：缓存命中率下降、上下文重复计费、失忆 1–2 轮）。
- 只有**新增对外能力或契约变化**才抬 minor；bugfix 与 UI 修正一律 patch，不用版本号凑进度（v1.13.0 曾因两处小修被点回 v1.12.2）。

## 2. 碰真实磁盘格式/迁移前，必须先在真实数据副本上验证

- **事故（v1.12.0）**：迁移校验把「内嵌 taskEvents 必须逐条 seq = previous + 1」写死；真实 `~/.dsh/session-collab/tasks.json` 中历史上被裁剪过的事件日志有 251 处 seq 跳号（14271 条、eventSequence=14804），于是 `init()` 抛 `session-collab task event log is corrupt`，同砚全部工具瘫痪。v1.12.1 才把校验放宽为严格递增、并以 `seq === eventSequence` 收尾。
- 硬规则：
  - 任何读写/迁移 `tasks.json`、`task-events.jsonl`、`trash.json`、旧内嵌 `taskEvents` 的改动，发布前必须**复制到真实数据副本**（先在 `~/.dsh/session-collab/` 备份原文件）跑 `init` → 二次 `init` → `replay` → 新提交续号，并确认失败路径不写盘（B-1）。
  - 旧档的现实形态优先于设计洁癖：**假设历史日志有洞、有旧格式、有非规范字段**，严格校验只用于真正的结构损坏，不用于历史裁剪。
  - 没有在真实数据副本上验过的迁移，不许发版。

## 3. 用户手动操作不得锁死协作流程

- **事故**：`assertTaskTurn` 要求 `collab_progress`/`collab_finish` 必须发生在投递任务的同一个 turn；用户手动切模型/路由后点「继续」产生新 chat-only 轮次，正式回传被拒 `current turn is not a task turn`，审查结果只能写在最终文本里。v1.12.2 删除该守卫，改由 `actor === task.targetSessionId` + `ACTIVE_TASK_STATES` + 授权投影保证身份。
- 硬规则：宿主层的用户操作（切模型、切路由、点继续、弹窗交互）**不是协作者身份变更**，不得作为拒绝任务回传的理由。turn 归属只用于**自动捕获**（防 chat-only 轮被误判为任务结果），不用于显式工具调用。
- 同理，Peer Chat 的同工作区硬边界（v1.9.0 已放宽为跨 cwd + 唤醒）也来自这条：不要把 UI/工作区便利性问题包装成安全门禁。

## 4. 写盘协议与故障保护

- 事件日志独立后（`task-events.jsonl`），提交点是 tasks.json 的 `eventSequence`：追加事件 → 原子写 tasks.json → 成功才更新内存、`lastEventSeqByTask`、投影；写失败截断回滚，截断失败置 `faulted` 拒绝后续写直到重启。
- 事件文件解析取最长合法严格递增前缀：末尾撕裂半行/超出 `eventSequence` 的多余行是可裁剪的未提交尾巴；已提交范围（≤E）损坏、缺少末尾 E、文件缺失仍 fail-closed。
- `init` 永远先在内存完成所有校验，通过后才按序落盘；任何校验失败不得创建/修改任何文件（B-1）。

## 5. 升级后必须让用户少重启、能回滚

- 涉及磁盘迁移的版本，迁移前备份真实 `tasks.json`/`trash.json`（`.bak-<version>-pre-migration-*`），并在 CHANGELOG 写明降级风险。
- 一次发布只带一组相关改动；不要让用户为了一个小修再重启一次。
- 汇报时区分「实测验证」与「未验证项」：真实宿主隔离 smoke、经纬未提交适配等如实列出，不拿单测通过冒充已验证。

## 6. 当前已知遗留（非阻塞，不急于排期）

- `archive-cleanup.js` 仍导出旧 `emptyTrash/pruneExpiredTrash/publicTrashView`（生产仅迁移用 `emptyTrash`）。
- `client.js` 与 `settings.js` 的 `WRITABLE_SETTING_KEYS` 双副本（已记录折中，服务端 strict 权威）。
- `init` 先写事件文件再写 tasks.json 有极短窗口；tasks 写失败时下次 init 会裁剪尾巴，不丢已提交事件。
- `chat.js` 与协作派发同时唤醒同一离线目标时，依赖宿主 `resolveAgent` 原子性（已记录残余条件）。
- 经纬 `dsh-jingwei` 工作区适配 sessionApi v2 的 `adapter.js`/`test/adapter.test.mjs` 未提交，需其侧随工作流提交。
