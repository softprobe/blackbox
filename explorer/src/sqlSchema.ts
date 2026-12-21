export type SqlColumn = {
  name: string;
  type: string;
};

export type SqlTable = {
  name: string;
  columns: readonly SqlColumn[];
};

function table(name: string, columns: readonly (readonly [string, string])[]): SqlTable {
  return {
    name,
    columns: columns.map(([columnName, type]) => ({ name: columnName, type })),
  };
}

export const DUCKLAKE_TABLES: readonly SqlTable[] = [
  table("scores", [
    ["score_id", "VARCHAR"],
    ["timestamp", "TIMESTAMP_NS"],
    ["trace_id", "VARCHAR"],
    ["span_id", "VARCHAR"],
    ["session_id", "VARCHAR"],
    ["name", "VARCHAR"],
    ["data_type", "VARCHAR"],
    ["numeric_value", "DOUBLE"],
    ["string_value", "VARCHAR"],
    ["boolean_value", "BOOLEAN"],
    ["source", "VARCHAR"],
    ["comment", "VARCHAR"],
    ["config_id", "VARCHAR"],
    ["author_id", "VARCHAR"],
    ["metadata", "VARIANT"],
    ["workspace_id", "VARCHAR"],
  ]),
  table("score_configs", [
    ["config_id", "VARCHAR"],
    ["timestamp", "TIMESTAMP_NS"],
    ["name", "VARCHAR"],
    ["data_type", "VARCHAR"],
    ["description", "VARCHAR"],
    ["min_value", "DOUBLE"],
    ["max_value", "DOUBLE"],
    ["categories", "VARCHAR"],
    ["author_id", "VARCHAR"],
    ["metadata", "VARIANT"],
    ["workspace_id", "VARCHAR"],
  ]),
  table("traces", [
    ["session_id", "VARCHAR"],
    ["trace_id", "VARCHAR"],
    ["span_id", "VARCHAR"],
    ["parent_span_id", "VARCHAR"],
    ["app_id", "VARCHAR"],
    ["organization_id", "VARCHAR"],
    ["workspace_id", "VARCHAR"],
    ["message_type", "VARCHAR"],
    ["span_kind", "VARCHAR"],
    ["timestamp", "TIMESTAMP_NS"],
    ["end_timestamp", "TIMESTAMP_NS"],
    ["attributes", "VARIANT"],
    ["resource_attributes", "VARIANT"],
    ["instrumentation_scope", "VARIANT"],
    ["links", "VARIANT"],
    ["events", "VARIANT"],
    ["status_code", "VARCHAR"],
    ["status_message", "VARCHAR"],
    ["http_request_method", "VARCHAR"],
    ["http_request_path", "VARCHAR"],
    ["http_request_headers", "VARCHAR"],
    ["http_request_body", "VARCHAR"],
    ["http_response_status_code", "INTEGER"],
    ["http_response_headers", "VARCHAR"],
    ["http_response_body", "VARCHAR"],
    ["observation_type", "VARCHAR"],
    ["model_name", "VARCHAR"],
    ["model_provider", "VARCHAR"],
    ["user_id", "VARCHAR"],
    ["input_tokens", "BIGINT"],
    ["output_tokens", "BIGINT"],
    ["total_tokens", "BIGINT"],
    ["total_cost", "DOUBLE"],
    ["session_attr_id", "VARCHAR"],
    ["service_name", "VARCHAR"],
    ["agent_id", "VARCHAR"],
    ["agent_name", "VARCHAR"],
  ]),
  table("logs", [
    ["session_id", "VARCHAR"],
    ["timestamp", "TIMESTAMP_NS"],
    ["observed_timestamp", "TIMESTAMP_NS"],
    ["severity_number", "INTEGER"],
    ["severity_text", "VARCHAR"],
    ["body", "VARCHAR"],
    ["attributes", "VARIANT"],
    ["resource_attributes", "VARIANT"],
    ["trace_id", "VARCHAR"],
    ["span_id", "VARCHAR"],
    ["workspace_id", "VARCHAR"],
    ["logger_name", "VARCHAR"],
    ["service_name", "VARCHAR"],
    ["deployment_environment", "VARCHAR"],
    ["session_attr_id", "VARCHAR"],
    ["user_id", "VARCHAR"],
    ["agent_id", "VARCHAR"],
    ["agent_name", "VARCHAR"],
  ]),
];

export function ducklakeSqlSchema(): Record<string, string[]> {
  const schema: Record<string, string[]> = {};
  for (const sqlTable of DUCKLAKE_TABLES) {
    schema[sqlTable.name] = sqlTable.columns.map((column) => column.name);
  }
  return schema;
}
