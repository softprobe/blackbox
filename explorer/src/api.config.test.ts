import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  loadConfig,
  loadOpsToken,
  saveConfig,
  saveOpsToken,
  shouldUseViteProxy,
} from "./api";

const KEY = "softprobe.explorer.config.v1";

describe("loadConfig", () => {
  const store = new Map<string, string>();

  beforeEach(() => {
    store.clear();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
      clear: () => store.clear(),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("identifies URLs that must use the Vite /v1 proxy in local DEV", () => {
    expect(shouldUseViteProxy("")).toBe(true);
    expect(shouldUseViteProxy("https://blackbox.softprobe.ai")).toBe(true);
    expect(shouldUseViteProxy("https://blackbox.softprobe.ai/")).toBe(true);
    expect(shouldUseViteProxy("http://127.0.0.1:8091")).toBe(true);
    expect(shouldUseViteProxy("http://localhost:8091")).toBe(true);
    expect(shouldUseViteProxy("https://staging.example.com")).toBe(false);
  });

  it("in DEV, proxies hosted and local TheLake URLs while retaining the Softprobe API Key", () => {
    expect(import.meta.env.DEV).toBe(true);
    localStorage.setItem(
      KEY,
      JSON.stringify({
        baseUrl: "https://blackbox.softprobe.ai",
        softprobeApiKey: "configured-key",
      }),
    );
    expect(loadConfig()).toEqual({
      baseUrl: "",
      softprobeApiKey: "configured-key",
    });

    localStorage.setItem(
      KEY,
      JSON.stringify({
        baseUrl: "http://127.0.0.1:8091",
        softprobeApiKey: "local-key",
      }),
    );
    expect(loadConfig()).toEqual({ baseUrl: "", softprobeApiKey: "local-key" });
  });

  it("in DEV, preserves intentional non-proxy remote bases", () => {
    expect(import.meta.env.DEV).toBe(true);
    const saved = {
      baseUrl: "https://staging.example.com",
      softprobeApiKey: "configured-key",
    };
    localStorage.setItem(KEY, JSON.stringify(saved));
    expect(loadConfig()).toEqual(saved);
  });

  it("ops unlock token stays in memory only (no localStorage)", () => {
    saveOpsToken("local-ops-token");
    expect(loadOpsToken()).toBe("local-ops-token");
    expect(localStorage.getItem("softprobe.explorer.opsToken.v1")).toBeNull();
    saveOpsToken("");
    expect(loadOpsToken()).toBe("");
  });

  it("in DEV, saveConfig writes the canonical API key field", () => {
    expect(import.meta.env.DEV).toBe(true);
    saveConfig({ baseUrl: "https://staging.example.com", softprobeApiKey: "key" });
    expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({
      baseUrl: "https://staging.example.com",
      softprobeApiKey: "key",
    });
  });
});
