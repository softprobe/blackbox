/**
 * HS256 JWT helpers for MCP OAuth clients + AES-GCM sealed auth codes.
 * Auth codes must not be readable JWTs (tokens must not appear in redirect URLs).
 */

function base64UrlToBytes(input: string): Uint8Array {
  const padded = input.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((input.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export async function signHs256Jwt(
  payload: Record<string, unknown>,
  secret: string,
): Promise<string> {
  const header = { alg: "HS256", typ: "JWT" };
  const headerB64 = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(header)));
  const payloadB64 = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const signingInput = `${headerB64}.${payloadB64}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput)),
  );
  return `${signingInput}.${bytesToBase64Url(sig)}`;
}

export async function verifyHs256Jwt(
  token: string,
  secret: string,
  opts: { iss: string; aud: string; nowSec?: number },
): Promise<Record<string, unknown> | null> {
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const parts = token.trim().split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;
  try {
    const header = JSON.parse(new TextDecoder().decode(base64UrlToBytes(headerB64))) as {
      alg?: string;
    };
    if (header.alg !== "HS256") return null;
  } catch {
    return null;
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const ok = await crypto.subtle.verify(
    "HMAC",
    key,
    base64UrlToBytes(sigB64) as BufferSource,
    new TextEncoder().encode(`${headerB64}.${payloadB64}`),
  );
  if (!ok) return null;
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(new TextDecoder().decode(base64UrlToBytes(payloadB64)));
  } catch {
    return null;
  }
  if (payload.iss !== opts.iss) return null;
  if (payload.aud !== opts.aud) return null;
  if (typeof payload.exp === "number" && payload.exp < nowSec) return null;
  return payload;
}

export async function sha256Base64Url(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return bytesToBase64Url(new Uint8Array(digest));
}

async function aesKeyFromSecret(secret: string): Promise<CryptoKey> {
  const material = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`softprobe-mcp-oauth-code-v1:${secret}`),
  );
  return crypto.subtle.importKey("raw", material, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

/** Opaque sealed blob: sp1.<iv+ciphertext base64url> */
export async function sealJson(payload: Record<string, unknown>, secret: string): Promise<string> {
  const key = await aesKeyFromSecret(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(JSON.stringify(payload));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain));
  const packed = new Uint8Array(iv.length + cipher.length);
  packed.set(iv, 0);
  packed.set(cipher, iv.length);
  return `sp1.${bytesToBase64Url(packed)}`;
}

export async function openSealedJson(
  sealed: string,
  secret: string,
  opts: { nowSec?: number } = {},
): Promise<Record<string, unknown> | null> {
  if (!sealed.startsWith("sp1.")) return null;
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  try {
    const packed = base64UrlToBytes(sealed.slice(4));
    if (packed.length < 13) return null;
    const iv = packed.slice(0, 12);
    const cipher = packed.slice(12);
    const key = await aesKeyFromSecret(secret);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      cipher as BufferSource,
    );
    const payload = JSON.parse(new TextDecoder().decode(plain)) as Record<string, unknown>;
    if (typeof payload.exp === "number" && payload.exp < nowSec) return null;
    return payload;
  } catch {
    return null;
  }
}

function isLoopbackHttpUrl(parsed: URL): boolean {
  return (
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "[::1]")
  );
}

/** True if uri is a safe OAuth redirect for public MCP clients. */
export function isAllowedRedirectUri(uri: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:") {
    return isLoopbackHttpUrl(parsed);
  }
  if (/^(javascript|data|file|vbscript):$/i.test(parsed.protocol)) return false;
  return /^[a-z][a-z0-9+.-]*:$/i.test(parsed.protocol);
}

export function matchesRegisteredRedirectUri(
  registeredUris: string[],
  candidateUri: string,
): boolean {
  if (registeredUris.includes(candidateUri)) return true;
  let candidate: URL;
  try {
    candidate = new URL(candidateUri);
  } catch {
    return false;
  }
  if (!isLoopbackHttpUrl(candidate)) return false;
  for (const registeredUri of registeredUris) {
    let registered: URL;
    try {
      registered = new URL(registeredUri);
    } catch {
      continue;
    }
    if (
      isLoopbackHttpUrl(registered) &&
      registered.hostname === candidate.hostname &&
      registered.pathname === candidate.pathname &&
      registered.search === candidate.search
    ) {
      return true;
    }
  }
  return false;
}
