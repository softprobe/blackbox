import type { WorkspaceRecord } from "../workspaceGateway";

/** UI-facing workspace label. */
export type WorkspaceView = {
  id: string;
  name: string;
  status: string;
  initials: string;
  role?: "owner" | "admin" | "member" | "viewer";
};

export function toWorkspaceView(workspace: WorkspaceRecord): WorkspaceView {
  const name = workspace.name?.trim() || `Workspace ${workspace.id.slice(0, 8)}`;
  const parts = name.split(/\s+/).filter(Boolean);
  const initials =
    parts.length >= 2
      ? `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase()
      : name.slice(0, 2).toUpperCase();
  return {
    id: workspace.id,
    name,
    status: workspace.status,
    initials: initials || "WS",
    ...(workspace.role ? { role: workspace.role } : {}),
  };
}
