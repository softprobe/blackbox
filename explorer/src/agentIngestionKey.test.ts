import { describe, expect, it, vi } from "vitest";
import { copyAgentIngestionKey, copyWorkspaceIngestionKey } from "./agentIngestionKey";

describe("copyAgentIngestionKey", () => {
  it("copies only the revealed Ingestion Key and caches it for the workspace", async () => {
    const writeClipboard = vi.fn(async (_value: string) => undefined);
    const cache = vi.fn();
    const reveal = vi.fn(async () => ({ ingestionKey: "spk_ingestion_secret", created: false }));

    await copyAgentIngestionKey("agent-1", "workspace-1", {
      loadCached: () => null,
      reveal,
      cache,
      writeClipboard,
    });

    expect(reveal).toHaveBeenCalledWith("agent-1");
    expect(cache).toHaveBeenCalledWith("workspace-1", "agent-1", "spk_ingestion_secret");
    expect(writeClipboard).toHaveBeenCalledExactlyOnceWith("spk_ingestion_secret");
  });

  it("uses a cached Ingestion Key without revealing it again", async () => {
    const writeClipboard = vi.fn(async (_value: string) => undefined);
    const reveal = vi.fn();

    await copyAgentIngestionKey("agent-1", "workspace-1", {
      loadCached: () => "spk_cached_secret",
      reveal,
      cache: vi.fn(),
      writeClipboard,
    });

    expect(reveal).not.toHaveBeenCalled();
    expect(writeClipboard).toHaveBeenCalledExactlyOnceWith("spk_cached_secret");
  });

  it("fails clearly if the Agent has no Ingestion Key", async () => {
    await expect(copyAgentIngestionKey("agent-1", undefined, {
      loadCached: () => null,
      reveal: vi.fn(async () => ({})),
      cache: vi.fn(),
      writeClipboard: vi.fn(async () => undefined),
    })).rejects.toThrow("Ingestion Key is unavailable");
  });
});

describe("copyWorkspaceIngestionKey", () => {
  it("lists keys if no keyId given, reveals the default key, and copies it", async () => {
    const writeClipboard = vi.fn(async (_value: string) => undefined);
    const list = vi.fn(async () => ({
      defaultKeyId: "key-def",
      keys: [{ keyId: "key-def", workspaceId: "ws-1", name: "Default", isDefault: true, prefix: "spk_def", createdAt: "2026-11-30T00:00:00Z", revokedAt: null }],
    }));
    const reveal = vi.fn(async () => ({
      keyId: "key-def",
      workspaceId: "ws-1",
      name: "Default",
      isDefault: true,
      ingestionKey: "spk_ws_secret",
      ingestionKeyPrefix: "spk_ws_s",
    }));

    const key = await copyWorkspaceIngestionKey("ws-1", undefined, { list, reveal, writeClipboard });
    expect(key).toBe("spk_ws_secret");
    expect(list).toHaveBeenCalledWith("ws-1");
    expect(reveal).toHaveBeenCalledWith("ws-1", "key-def");
    expect(writeClipboard).toHaveBeenCalledExactlyOnceWith("spk_ws_secret");
  });
});
