// 唯一任务状态集合：区分真实持久状态、内核活动状态与展示派生状态。
// 展示派生状态（reviewing/modifying/stop-requested）不是 task.status，不进入写守卫已知状态判定。
export const TASK_STATES = Object.freeze(new Set([
  'queued', 'dispatching', 'dispatched', 'delivery-unknown',
  'completed', 'cancelled', 'stopped', 'failed',
]))

export const ACTIVE_TASK_STATES = Object.freeze(new Set([
  'dispatching', 'dispatched', 'delivery-unknown',
]))

// classifyTask 的通知终态检查。
export const NOTICE_TERMINAL_STATES = Object.freeze(new Set([
  'completed', 'cancelled', 'stopped',
]))

// archive-cleanup 的 stop-pending 保护集合。
export const CLEANUP_TERMINAL_STATUSES = Object.freeze(new Set([
  'completed', 'cancelled', 'stopped', 'failed', 'delivery-unknown',
]))

// RPC area=active 与客户端展示判据（7 成员，含 3 个展示派生状态）。
export const SNAPSHOT_ACTIVE_STATUSES = Object.freeze(new Set([
  'queued', 'dispatching', 'dispatched', 'reviewing', 'modifying', 'stop-requested', 'delivery-unknown',
]))

// 授权占用谓词：acknowledged 的 delivery-unknown 不再占用 active 授权，但仍是可 transition 的活动任务。
export function isActiveGrantTask(task) {
  return ACTIVE_TASK_STATES.has(task?.status)
    && !(typeof task?.acknowledgedAt === 'string' && task.acknowledgedAt.length > 0)
}
