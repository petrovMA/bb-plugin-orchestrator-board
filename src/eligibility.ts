export interface Role { role: string; source: string | null; base?: string }
export interface Candidate {
  parentThreadId: string | null;
  deletedAt?: number | null;
  archivedAt: number | null;
}
export function hasCoordinatorRole(role: Role) {
  return role.role === "orchestrator" || role.base === "orchestrator";
}
export function isOpenRoot(thread: Candidate) {
  return thread.parentThreadId === null && thread.archivedAt === null && thread.deletedAt == null;
}
