/**
 * Web session replay pane — rrweb-player ported from softprobe/dashboard
 * `SessionDetailsModal` (main). Loads batches from thelake
 * `GET /v1/llm/sessions/{id}/recording`.
 *
 * Scales the recording to the pane width (and available height) so the
 * session viewport is not clipped inside a fixed box.
 */

import { useEffect, useRef, useState } from "react";
import rrwebPlayer from "rrweb-player";
import { unpack } from "@rrweb/packer";
import "rrweb-player/dist/style.css";

import {
  getSessionRecording,
  type ExplorerConfig,
  type SessionDetail,
} from "../api";
import { useT } from "../i18n";
import {
  CONTROLLER_HEIGHT,
  getScaledViewport,
  type ViewportArea,
  type RrwebEventLike,
} from "./webReplayViewport";
import "./WebReplayPane.css";

type Props = {
  config: ExplorerConfig;
  session: SessionDetail;
};

type RrwebEvent = RrwebEventLike;

function decompressEvents(events: RrwebEvent[]): RrwebEventLike[] {
  return events.map((event) => {
    if (!event.isCompressed) return event;
    try {
      return {
        ...event,
        data: unpack(event.data as string),
        isCompressed: undefined,
      };
    } catch (err) {
      console.error("Failed to decompress rrweb event:", err);
      return event;
    }
  });
}

function mountPlayer(
  target: HTMLDivElement,
  events: RrwebEventLike[],
  viewport: ViewportArea,
): { $destroy?: () => void } {
  target.innerHTML = "";
  const instance = new rrwebPlayer({
    target,
    props: {
      events,
      // Display size — rrweb scales the recorded page into this box.
      width: viewport.playerWidth,
      height: viewport.playerHeight,
      autoPlay: false,
      showController: true,
      skipInactive: true,
      mouseTail: true,
      triggerFocus: false,
    },
  }) as { $destroy?: () => void };

  const player = target.querySelector(".rr-player") as HTMLElement | null;
  if (player) {
    player.style.width = `${viewport.playerWidth}px`;
    player.style.height = `${viewport.playerHeight + CONTROLLER_HEIGHT}px`;
  }
  return instance;
}

export function WebReplayPane({ config, session }: Props) {
  const t = useT();
  const playerContainerRef = useRef<HTMLDivElement>(null);
  const playerInstanceRef = useRef<{ $destroy?: () => void } | null>(null);
  const eventsRef = useRef<RrwebEventLike[] | null>(null);
  const lastSizeRef = useRef<{ w: number; h: number } | null>(null);
  const [status, setStatus] = useState<"loading" | "empty" | "ready" | "error">(
    "loading",
  );
  const [error, setError] = useState<string | null>(null);
  const [meta, setMeta] = useState<Record<string, string>>({});
  const [truncated, setTruncated] = useState(false);

  // Fetch + decompress once per session window.
  useEffect(() => {
    const ac = new AbortController();
    setStatus("loading");
    setError(null);
    eventsRef.current = null;
    lastSizeRef.current = null;
    setTruncated(false);
    playerInstanceRef.current?.$destroy?.();
    playerInstanceRef.current = null;
    if (playerContainerRef.current) playerContainerRef.current.innerHTML = "";

    void (async () => {
      try {
        const recording = await getSessionRecording(
          config,
          session.session_id,
          ac.signal,
        );
        if (ac.signal.aborted) return;

        const raw = (recording.events ?? []) as RrwebEvent[];
        const allEvents = decompressEvents(raw).sort(
          (a, b) => a.timestamp - b.timestamp,
        );

        if (allEvents.length === 0) {
          setStatus("empty");
          return;
        }

        const attrs = recording.batches[0]?.attributes ?? {};
        const start = allEvents[0]!.timestamp;
        const end = allEvents[allEvents.length - 1]!.timestamp;
        setMeta({
          ...attrs,
          duration: `${Math.max(0, Math.floor((end - start) / 1000))}s`,
          batches: String(recording.batches.length),
        });
        setTruncated(recording.truncated === true);
        eventsRef.current = allEvents;
        setStatus("ready");
      } catch (err) {
        if (ac.signal.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
        setStatus("error");
      }
    })();

    return () => {
      ac.abort();
      playerInstanceRef.current?.$destroy?.();
      playerInstanceRef.current = null;
      eventsRef.current = null;
      lastSizeRef.current = null;
      if (playerContainerRef.current) playerContainerRef.current.innerHTML = "";
    };
  }, [config, session.session_id]);

  // Mount / remount player to fit the pane whenever ready or resized.
  useEffect(() => {
    if (status !== "ready") return;
    const target = playerContainerRef.current;
    const events = eventsRef.current;
    if (!target || !events?.length) return;

    let raf = 0;
    const paint = () => {
      const fitWidth = target.clientWidth;
      // Frame area only — controller is overlaid at the bottom of .rr-player.
      const fitHeight = Math.max(1, target.clientHeight - CONTROLLER_HEIGHT);
      if (fitWidth < 1) return;

      const viewport = getScaledViewport(events, fitWidth, fitHeight);
      const prev = lastSizeRef.current;
      // Skip rebuild when floored display size is unchanged (column drag noise).
      if (
        prev &&
        prev.w === viewport.playerWidth &&
        prev.h === viewport.playerHeight &&
        playerInstanceRef.current
      ) {
        return;
      }

      lastSizeRef.current = {
        w: viewport.playerWidth,
        h: viewport.playerHeight,
      };
      playerInstanceRef.current?.$destroy?.();
      playerInstanceRef.current = mountPlayer(target, events, viewport);
    };

    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(paint);
    };

    schedule();
    const ro = new ResizeObserver(schedule);
    ro.observe(target);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      playerInstanceRef.current?.$destroy?.();
      playerInstanceRef.current = null;
      lastSizeRef.current = null;
      target.innerHTML = "";
    };
  }, [status, session.session_id]);

  return (
    <div className="v62-webreplay">
      {status === "loading" ? (
        <p className="v62-webreplay__status">{t("v62.webReplayLoading")}</p>
      ) : null}
      {status === "empty" ? (
        <p className="v62-webreplay__status" role="status">
          {t("v62.webReplayEmpty")}
        </p>
      ) : null}
      {status === "error" ? (
        <p className="v62-webreplay__status v62-webreplay__status--error" role="alert">
          {t("v62.webReplayError", { err: error ?? "" })}
        </p>
      ) : null}
      <div
        ref={playerContainerRef}
        className="v62-webreplay__player"
        data-ready={status === "ready" ? "" : undefined}
        aria-hidden={status !== "ready"}
      />
      {status === "ready" && Object.keys(meta).length > 0 ? (
        <div className="v62-webreplay__meta">
          {truncated ? (
            <span className="v62-webreplay__trunc">{t("v62.webReplayTruncated")}</span>
          ) : null}
          {meta._sp_url ? (
            <span>
              {meta._sp_url}
              {meta._sp_browser ? ` · ${meta._sp_browser}` : ""}
              {meta.duration ? ` · ${meta.duration}` : ""}
            </span>
          ) : (
            <span>
              {meta.batches ? `${meta.batches} batches` : ""}
              {meta.duration ? ` · ${meta.duration}` : ""}
            </span>
          )}
        </div>
      ) : null}
    </div>
  );
}
