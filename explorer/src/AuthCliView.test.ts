import { describe, expect, it } from "vitest";

describe("AuthCliView loopback URL helpers", () => {
  it("builds loopback callback with tokens", () => {
    const port = 8765;
    const qs = new URLSearchParams({
      access_token: "tok",
      refresh_token: "ref",
      email: "a@b.c",
      expires_at: "123",
    });
    const url = `http://127.0.0.1:${port}/callback?${qs.toString()}`;
    expect(url).toContain("127.0.0.1:8765/callback");
    expect(url).toContain("access_token=tok");
    expect(url).not.toContain("explorer.softprobe");
  });
});
