/** Local copy of rrweb EventType.Meta — avoids broken @rrweb/types package exports. */
export const EVENT_META = 4;

export type RrwebEventLike = {
  type: number;
  data: unknown;
  timestamp: number;
  isCompressed?: boolean;
};

/** Fallback when Meta event is missing (typical laptop chat). */
export const DEFAULT_RECORD_WIDTH = 1280;
export const DEFAULT_RECORD_HEIGHT = 720;
export const CONTROLLER_HEIGHT = 80;

export type ViewportArea = {
  /** Recorded page size (from Meta, or defaults). */
  recordWidth: number;
  recordHeight: number;
  /** Display size passed to rrweb-player (fits the pane). */
  playerWidth: number;
  playerHeight: number;
  scale: number;
};

export function getRecordedViewport(allEvents: RrwebEventLike[]): {
  width: number;
  height: number;
} {
  const viewportEvent = allEvents.find((e) => e.type === EVENT_META);
  if (
    viewportEvent &&
    viewportEvent.data &&
    typeof viewportEvent.data === "object" &&
    "width" in viewportEvent.data &&
    "height" in viewportEvent.data
  ) {
    const { width, height } = viewportEvent.data as {
      width: number;
      height: number;
    };
    if (width > 0 && height > 0) return { width, height };
  }
  return { width: DEFAULT_RECORD_WIDTH, height: DEFAULT_RECORD_HEIGHT };
}

/**
 * Fit the recorded viewport into `fitWidth` × `fitHeight`, preferring width.
 * Callers must pass the real pane size (do not inflate above the box — that
 * reintroduces clipping). `scale` may be < 1 or > 1.
 */
export function getScaledViewport(
  allEvents: RrwebEventLike[],
  fitWidth: number,
  fitHeight: number,
): ViewportArea {
  const { width: recordWidth, height: recordHeight } =
    getRecordedViewport(allEvents);
  const maxW = Math.max(1, fitWidth);
  const maxH = Math.max(1, fitHeight);

  // Prefer filling width; shrink further only if height would overflow.
  let scale = maxW / recordWidth;
  if (recordHeight * scale > maxH) {
    scale = maxH / recordHeight;
  }

  return {
    recordWidth,
    recordHeight,
    playerWidth: Math.max(1, Math.floor(recordWidth * scale)),
    playerHeight: Math.max(1, Math.floor(recordHeight * scale)),
    scale,
  };
}
