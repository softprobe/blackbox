/**
 * Span-level Annotate panel (019): pick a score config, enter a typed value,
 * POST /v1/llm/scores with source=annotation.
 *
 * Kept separate from ScoreButtons (quick human_verdict): configs are the
 * schema source of truth; human_verdict is a fixed categorical shortcut that
 * still goes through createScore via createVerdict.
 *
 * Requires thelake GET /v1/llm/score-configs (feat/019-score-configs).
 */

import { useEffect, useState, type FormEvent } from "react";

import {
  createScore,
  DEFAULT_QUEUE_SCORE_NAME,
  listScoreConfigs,
  loadAuthorId,
  type ExplorerConfig,
  type SpanSummary,
  type Score,
  type ScoreConfig,
} from "./api";
import { useT } from "./i18n";

type Props = {
  config: ExplorerConfig;
  span: SpanSummary;
  /** Prefer reload-from-GET; may throw so AnnotateForm can warn without retrying POST. */
  onSaved: (score: Score) => void | Promise<void>;
};

export function AnnotateForm({ config, span, onSaved }: Props) {
  const t = useT();
  const [configs, setConfigs] = useState<ScoreConfig[]>([]);
  const [configId, setConfigId] = useState("");
  const [booleanValue, setBooleanValue] = useState("true");
  const [numericValue, setNumericValue] = useState("1");
  const [stringValue, setStringValue] = useState("");
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [messageKind, setMessageKind] = useState<"ok" | "warn" | "err">("ok");
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [configsReady, setConfigsReady] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoadErr(null);
    setConfigsReady(false);
    listScoreConfigs(config)
      .then((items) => {
        if (cancelled) return;
        setConfigs(items);
        setConfigsReady(true);
        if (items.length === 0) {
          setLoadErr(t("ann.emptyConfigs"));
          return;
        }
        const preferred =
          items.find((item) => item.name === DEFAULT_QUEUE_SCORE_NAME) ?? items[0];
        if (preferred) setConfigId(preferred.config_id);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setConfigsReady(true);
          setLoadErr(
            error instanceof Error ? error.message : t("ann.loadFailed"),
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [config, t]);

  // Remount via key={span_id} is the primary reset; clear drafts if the same
  // instance ever receives a different span.
  useEffect(() => {
    setBooleanValue("true");
    setNumericValue("1");
    setStringValue("");
    setComment("");
    setMessage(null);
  }, [span.span_id]);

  const selected = configs.find((item) => item.config_id === configId);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!selected || busy) return;
    if (selected.data_type === "numeric") {
      const n = Number(numericValue);
      if (!Number.isFinite(n)) {
        setMessageKind("err");
        setMessage(t("ann.badNumber"));
        return;
      }
    }
    setBusy(true);
    setMessage(null);
    try {
      const metadata: Record<string, string> = {};
      if (selected.name === "expected_output") {
        metadata.role = "expected";
      }
      const score = await createScore(config, {
        scoreId: crypto.randomUUID(),
        name: selected.name,
        dataType: selected.data_type,
        source: "annotation",
        spanId: span.span_id,
        traceId: span.trace_id,
        sessionId: span.session_id,
        configId: selected.config_id,
        authorId: loadAuthorId() || undefined,
        comment: comment || undefined,
        booleanValue:
          selected.data_type === "boolean" ? booleanValue === "true" : undefined,
        numericValue:
          selected.data_type === "numeric" ? Number(numericValue) : undefined,
        stringValue:
          selected.data_type === "categorical" || selected.data_type === "text"
            ? stringValue
            : undefined,
        metadata,
      });
      setComment("");
      setStringValue("");
      setMessageKind("ok");
      setMessage(t("ann.saved"));
      try {
        await onSaved(score);
      } catch (refreshError) {
        // Score is immutable and already stored; do not present as save failure
        // (retry would mint another score_id).
        setMessageKind("warn");
        setMessage(
          refreshError instanceof Error
            ? t("ann.savedRefreshFailed", { err: refreshError.message })
            : t("ann.savedRefreshFailedGeneric"),
        );
      }
    } catch (error) {
      setMessageKind("err");
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  if (loadErr) {
    return (
      <div className="annotate">
        <div className="annotate__title">{t("ann.title")}</div>
        <p className="annotate__msg annotate__msg--err">{loadErr}</p>
      </div>
    );
  }

  return (
    <form className="annotate" onSubmit={(e) => void submit(e)}>
      <div className="annotate__title">{t("ann.title")}</div>
      <label className="annotate__field">
        <span>{t("ann.config")}</span>
        <select
          className="input"
          value={configId}
          onChange={(e) => setConfigId(e.target.value)}
          required
          disabled={!configsReady || !configs.length}
        >
          {!configsReady ? (
            <option value="">{t("ann.loadingConfigs")}</option>
          ) : null}
          {configs.map((item) => (
            <option key={item.config_id} value={item.config_id}>
              {item.name} ({item.data_type})
            </option>
          ))}
        </select>
      </label>
      {selected?.data_type === "boolean" ? (
        <label className="annotate__field">
          <span>{t("ann.value")}</span>
          <select
            className="input"
            value={booleanValue}
            onChange={(e) => setBooleanValue(e.target.value)}
          >
            <option value="true">true</option>
            <option value="false">false</option>
          </select>
        </label>
      ) : null}
      {selected?.data_type === "numeric" ? (
        <label className="annotate__field">
          <span>{t("ann.value")}</span>
          <input
            className="input"
            type="number"
            step="any"
            value={numericValue}
            onChange={(e) => setNumericValue(e.target.value)}
            required
          />
        </label>
      ) : null}
      {selected?.data_type === "categorical" ? (
        <label className="annotate__field">
          <span>{t("ann.value")}</span>
          <select
            className="input"
            value={stringValue}
            onChange={(e) => setStringValue(e.target.value)}
            required
          >
            <option value="">{t("ann.selectValue")}</option>
            {(selected.categories ?? []).map((category) => (
              <option key={category} value={category}>
                {category}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {selected?.data_type === "text" ? (
        <label className="annotate__field">
          <span>
            {selected.name === "expected_output"
              ? t("ann.expectedOutput")
              : t("ann.text")}
          </span>
          <textarea
            className="input"
            rows={4}
            value={stringValue}
            onChange={(e) => setStringValue(e.target.value)}
            required
          />
        </label>
      ) : null}
      <label className="annotate__field">
        <span>{t("ann.comment")}</span>
        <input
          className="input"
          value={comment}
          onChange={(e) => setComment(e.target.value)}
          placeholder={t("ann.commentPh")}
        />
      </label>
      <button
        className="btn btn--sm btn--primary"
        disabled={busy || !selected}
        type="submit"
      >
        {busy ? t("ann.saving") : t("ann.save")}
      </button>
      {message ? (
        <p
          className={`annotate__msg${
            messageKind === "err"
              ? " annotate__msg--err"
              : messageKind === "warn"
                ? " annotate__msg--warn"
                : ""
          }`}
        >
          {message}
        </p>
      ) : null}
    </form>
  );
}
