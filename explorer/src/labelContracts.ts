import type { CreateScoreInput, Score, ScoreConfig } from "./api";

export function labelFieldId(configId: string | null | undefined, name: string, configs: ScoreConfig[]): string {
  const byId = new Map(configs.map((item) => [item.config_id, item]));
    let id = configId ?? configs.find((item) => item.name === name)?.config_id;
    if (!id) return `name:${name}`;
    const seen = new Set<string>();
    while (id && !seen.has(id)) {
      seen.add(id);
      const previous: string | undefined = byId.get(id)?.metadata?.supersedes;
      if (!previous) break;
      id = previous;
    }
    return `config:${id}`;
}

export function latestSessionLabels(scores: Score[], configs: ScoreConfig[], sessionId: string): Score[] {
  function timestampNanos(value: string | null | undefined): bigint {
    const milliseconds = Date.parse(value ?? "");
    if (!Number.isFinite(milliseconds)) return 0n;
    const fraction = /\.(\d+)(?:Z|[+-]\d\d:\d\d)$/i.exec(value ?? "")?.[1] ?? "";
    const submillisecond = Number(fraction.padEnd(9, "0").slice(3, 9)) || 0;
    return BigInt(milliseconds) * 1_000_000n + BigInt(submillisecond);
  }
  const latest = new Map<string, Score>();
  for (const score of scores) {
    if (score.source !== "annotation" || score.session_id !== sessionId || score.span_id || (score.trace_id && score.name !== "human_verdict")) continue;
    const key = labelFieldId(score.config_id, score.name, configs);
    const current = latest.get(key);
    const time = timestampNanos(score.timestamp);
    const currentTime = timestampNanos(current?.timestamp);
    if (!current || time > currentTime || (time === currentTime && score.score_id > current.score_id)) latest.set(key, score);
  }
  return [...latest.values()];
}

export function activeLabelDefinitions(configs: ScoreConfig[]): ScoreConfig[] {
  const superseded = new Set(configs.map((item) => item.metadata?.supersedes).filter(Boolean));
  return configs.filter((item) => !superseded.has(item.config_id));
}

export function labelRole(config: ScoreConfig): "review" | "expectation" {
  return config.metadata?.label_role === "expectation" || (!config.metadata?.label_role && config.name === "expected_output") ? "expectation" : "review";
}

export function labelValue(config: ScoreConfig, value: string): Pick<CreateScoreInput, "booleanValue" | "numericValue" | "stringValue"> {
  if (!value.trim()) throw new Error("Choose or enter a value.");
  switch (config.data_type) {
    case "boolean":
      if (value !== "true" && value !== "false") throw new Error("Choose yes or no.");
      return { booleanValue: value === "true" };
    case "numeric": {
      const number = Number(value);
      if (!Number.isFinite(number) || (config.min_value != null && number < config.min_value) || (config.max_value != null && number > config.max_value)) throw new Error("Enter a number within the allowed range.");
      return { numericValue: number };
    }
    case "categorical":
      if (!config.categories?.includes(value)) throw new Error("Choose an allowed value.");
      return { stringValue: value };
    case "text": return { stringValue: value };
  }
}

export function scoreTarget(sessionId: string, span: { trace_id: string; span_id: string } | null) {
  return span ? { sessionId, traceId: span.trace_id, spanId: span.span_id } : { sessionId };
}
