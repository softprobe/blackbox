import { describe, expect, it } from "vitest";

import { getRecordedViewport, getScaledViewport } from "./webReplayViewport";

type Ev = { type: number; data: unknown; timestamp: number };

function meta(width: number, height: number): Ev {
  return { type: 4, data: { width, height }, timestamp: 1 };
}

describe("getScaledViewport — fit pane width", () => {
  it("reads Meta viewport", () => {
    expect(getRecordedViewport([meta(1920, 1080)])).toEqual({
      width: 1920,
      height: 1080,
    });
  });

  it("falls back when Meta is missing", () => {
    expect(getRecordedViewport([{ type: 2, data: {}, timestamp: 1 }])).toEqual({
      width: 1280,
      height: 720,
    });
  });

  it("scales down a wide recording to fit width", () => {
    const v = getScaledViewport([meta(1920, 1080)], 960, 2000);
    expect(v.scale).toBeCloseTo(0.5);
    expect(v.playerWidth).toBe(960);
    expect(v.playerHeight).toBe(540);
  });

  it("further shrinks when height would overflow", () => {
    const v = getScaledViewport([meta(1920, 1080)], 960, 270);
    expect(v.scale).toBeCloseTo(0.25);
    expect(v.playerWidth).toBe(480);
    expect(v.playerHeight).toBe(270);
  });

  it("can upscale a small recording to fill width", () => {
    const v = getScaledViewport([meta(640, 360)], 1280, 2000);
    expect(v.scale).toBeCloseTo(2);
    expect(v.playerWidth).toBe(1280);
    expect(v.playerHeight).toBe(720);
  });

  it("never invents a player larger than the fit box", () => {
    const v = getScaledViewport([meta(1920, 1080)], 200, 100);
    expect(v.playerWidth).toBeLessThanOrEqual(200);
    expect(v.playerHeight).toBeLessThanOrEqual(100);
  });
});
