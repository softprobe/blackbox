/**
 * Encrypt Slack bot tokens at rest (AES-GCM).
 * Key material: SHA-256 of SLACK_TOKEN_ENCRYPTION_KEY.
 */

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary);
}

function base64ToBytes(input: string): Uint8Array {
  const binary = atob(input);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function deriveAesKey(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

/** Ciphertext format: base64(iv[12] || ciphertext+tag) */
export async function encryptSecret(plaintext: string, encryptionKey: string): Promise<string> {
  if (!encryptionKey.trim()) throw new Error("encryption key is not configured");
  const key = await deriveAesKey(encryptionKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(plaintext),
  );
  const combined = new Uint8Array(iv.length + encrypted.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(encrypted), iv.length);
  return bytesToBase64(combined);
}

export async function decryptSecret(ciphertextB64: string, encryptionKey: string): Promise<string> {
  if (!encryptionKey.trim()) throw new Error("encryption key is not configured");
  const key = await deriveAesKey(encryptionKey);
  const combined = base64ToBytes(ciphertextB64);
  if (combined.length < 13) throw new Error("Invalid ciphertext");
  const iv = combined.slice(0, 12);
  const data = combined.slice(12);
  const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, data);
  return new TextDecoder().decode(decrypted);
}

export function botTokenPrefix(token: string): string {
  const t = token.trim();
  if (t.length <= 8) return "xoxb-…";
  return `${t.slice(0, 5)}…${t.slice(-4)}`;
}
