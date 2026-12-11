/**
 * Workspace control-plane tables live in schema workspace_${ENVIRONMENT}
 * on the shared login Postgres host. PostgREST Accept-Profile / Content-Profile.
 */

export type WorkspaceDbEnv = {
  ENVIRONMENT?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
};

export function workspaceDbSchema(env: WorkspaceDbEnv): string {
  const name = (env.ENVIRONMENT || "").trim();
  if (!name) throw new Error("ENVIRONMENT is required");
  return `workspace_${name}`;
}

/** Headers for workspace-schema PostgREST calls (service role). */
export function workspaceRestHeaders(
  env: WorkspaceDbEnv,
  initHeaders?: HeadersInit,
): Headers {
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error("Supabase is not configured");
  const schema = workspaceDbSchema(env);
  const headers = new Headers(initHeaders);
  headers.set("apikey", key);
  headers.set("authorization", `Bearer ${key}`);
  if (!headers.has("accept")) headers.set("accept", "application/json");
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  headers.set("Accept-Profile", schema);
  headers.set("Content-Profile", schema);
  return headers;
}
