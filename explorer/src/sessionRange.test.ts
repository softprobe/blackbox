import { afterEach, describe, expect, it, vi } from "vitest";

import {
  defaultFilters,
  filtersFromSearchParams,
  filtersToSearchParams,
  resolveSearchFilters,
  type SearchFilters,
} from "./api";
import {
  DEFAULT_SESSION_RANGE,
  formatTimeRangeLabel,
  resolveBoundedTimeWindow,
  resolveTimeRangeSec,
  timeRangePartsFromValue,
  timeRangeValueFromParts,
} from "./sessionRange";

describe("session list URL filters (range + agent)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("defaults to rolling 7d without absolute from/to in the URL", () => {
    const f = defaultFilters();
    expect(f.range).toBe(DEFAULT_SESSION_RANGE);
    const params = filtersToSearchParams(f);
    expect(params.get("range")).toBe("7d");
    expect(params.get("from")).toBeNull();
    expect(params.get("to")).toBeNull();
  });

  it("round-trips range and agent in the address bar", () => {
    const filters: SearchFilters = {
      ...defaultFilters(),
      range: "24h",
      agent: "support-refund-agent",
    };
    const params = filtersToSearchParams(filters);
    expect(params.toString()).toBe("range=24h&agent=support-refund-agent");
    const parsed = filtersFromSearchParams(params);
    expect(parsed.range).toBe("24h");
    expect(parsed.agent).toBe("support-refund-agent");
    expect(parsed.from).toBe("");
    expect(parsed.to).toBe("");
  });

  it("keeps legacy absolute from/to as a custom (non-relative) window", () => {
    const params = new URLSearchParams(
      "from=2026-09-05T22:19:31Z&to=2026-09-12T22:19:31Z",
    );
    const parsed = filtersFromSearchParams(params);
    expect(parsed.range).toBe("");
    expect(parsed.from).toBe("2026-09-05T22:19:31Z");
    expect(parsed.to).toBe("2026-09-12T22:19:31Z");
    expect(filtersToSearchParams(parsed).get("range")).toBeNull();
  });

  it("migrates legacy query=agentName into agent= and drops query", () => {
    const params = new URLSearchParams(
      "range=1h&query=support-refund-agent",
    );
    const parsed = filtersFromSearchParams(params);
    expect(parsed.range).toBe("1h");
    expect(parsed.agent).toBe("support-refund-agent");
    expect(parsed.query).toBe("");
    expect(filtersToSearchParams(parsed).toString()).toBe(
      "range=1h&agent=support-refund-agent",
    );
  });

  it("resolves last 3 and 6 calendar months ending now", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-28T20:51:45Z"));
    expect(resolveSearchFilters({ ...defaultFilters(), range: "3mo" }).from).toBe(
      "2026-07-28T20:51:45Z",
    );
    expect(resolveSearchFilters({ ...defaultFilters(), range: "6mo" }).from).toBe(
      "2026-04-28T20:51:45Z",
    );
    expect(filtersToSearchParams({ ...defaultFilters(), range: "3mo" }).get("range")).toBe("3mo");
  });

  it("resolves relative range to ending-now on each query", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-12T23:30:00Z"));
    const resolved = resolveSearchFilters({
      ...defaultFilters(),
      range: "7d",
    });
    expect(resolved.to).toBe("2026-09-12T23:30:00Z");
    expect(resolved.from).toBe("2026-09-05T23:30:00Z");
  });

  it("resolveBoundedTimeWindow fills missing or inverted bounds deterministically", () => {
    const now = new Date("2026-11-12T20:00:00Z");
    expect(resolveBoundedTimeWindow({ now })).toEqual({
      from: "2026-08-14T20:00:00.000Z",
      to: "2026-11-12T20:05:00.000Z",
    });
    expect(
      resolveBoundedTimeWindow({
        from: "2026-11-10T00:00:00Z",
        now,
      }),
    ).toEqual({
      from: "2026-11-10T00:00:00Z",
      to: "2026-11-12T20:05:00.000Z",
    });
    expect(
      resolveBoundedTimeWindow({
        from: "2026-11-12T00:00:00Z",
        to: "2026-11-10T00:00:00Z",
        now,
      }),
    ).toEqual({
      from: "2026-08-12T00:00:00.000Z",
      to: "2026-11-10T00:00:00Z",
    });
    expect(
      resolveBoundedTimeWindow({
        from: "2026-11-10T08:00:00+08:00",
        to: "Nov 11, 2026 00:00:00 GMT",
        now,
      }),
    ).toEqual({
      from: "2026-11-10T00:00:00.000Z",
      to: "2026-11-11T00:00:00.000Z",
    });
  });

  it("timeRangeValueFromParts, resolveTimeRangeSec, and formatTimeRangeLabel handle presets and custom ranges", () => {
    const preset = timeRangeValueFromParts("24h", "", "");
    expect(preset).toEqual({ kind: "preset", key: "24h" });
    expect(timeRangePartsFromValue(preset)).toEqual({ range: "24h", from: "", to: "" });
    expect(formatTimeRangeLabel(preset)).toBe("Last 24 hours");
    expect(resolveTimeRangeSec(preset, 1_700_000_001_200, 15)).toEqual({
      startSec: 1_700_000_010 - 86_400,
      endSec: 1_700_000_010,
    });

    const custom = timeRangeValueFromParts("", "2026-11-10T01:00:00Z", "2026-11-10T03:30:00Z");
    expect(custom).toEqual({
      kind: "custom",
      from: "2026-11-10T01:00:00Z",
      to: "2026-11-10T03:30:00Z",
    });
    expect(timeRangePartsFromValue(custom)).toEqual({
      range: "",
      from: "2026-11-10T01:00:00Z",
      to: "2026-11-10T03:30:00Z",
    });
    expect(resolveTimeRangeSec(custom)).toEqual({
      startSec: Math.floor(Date.parse("2026-11-10T01:00:00Z") / 1000),
      endSec: Math.ceil(Date.parse("2026-11-10T03:30:00Z") / 1000),
    });
    expect(formatTimeRangeLabel(custom)).not.toBe("Custom range");

    expect(timeRangeValueFromParts("", "", "", "1h")).toEqual({ kind: "preset", key: "1h" });
  });
});
