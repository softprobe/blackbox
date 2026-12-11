import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret } from "./slackCrypto";

describe("encryptSecret / decryptSecret", () => {
  it("round-trips plaintext with AES-GCM", async () => {
    const key = "test-agent-ingestion-key-encryption-material";
    const plaintext = "spk_abcdefghijklmnopqrstuvwx";
    const ciphertext = await encryptSecret(plaintext, key);
    expect(ciphertext).not.toContain(plaintext);
    expect(await decryptSecret(ciphertext, key)).toBe(plaintext);
  });

  it("rejects empty encryption key", async () => {
    await expect(encryptSecret("spk_x", "  ")).rejects.toThrow(/encryption key/i);
  });
});
