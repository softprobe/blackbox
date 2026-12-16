import { createClient, type Session, type SupabaseClient } from "@supabase/supabase-js";

export type UtmParams = {
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
};

const UTM_STORAGE_KEY = "sp_signup_utm";

let client: SupabaseClient | null = null;

export function localAuthMode(): boolean {
  return import.meta.env.VITE_AUTH_MODE?.trim().toLowerCase() === "local";
}

export async function fetchServerAuthMode(): Promise<"local" | "supabase"> {
  try {
    const res = await fetch("/api/auth/config", { headers: { Accept: "application/json" } });
    if (!res.ok) return "supabase";
    const body = (await res.json()) as { authMode?: unknown };
    return body.authMode === "local" ? "local" : "supabase";
  } catch {
    return "supabase";
  }
}

export function supabaseConfigured(): boolean {
  const url = import.meta.env.VITE_SUPABASE_URL?.trim();
  const key = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim();
  return Boolean(url && key);
}

export function getSupabase(): SupabaseClient | null {
  if (!supabaseConfigured()) return null;
  if (!client) {
    client = createClient(
      import.meta.env.VITE_SUPABASE_URL!.trim(),
      import.meta.env.VITE_SUPABASE_ANON_KEY!.trim(),
      {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          // OAuth and legacy email-link callbacks return tokens in the URL hash.
          // Password sign-in persists the session directly in this browser.
          detectSessionInUrl: true,
          flowType: "implicit",
        },
      },
    );
  }
  return client;
}

export function authCallbackUrl(): string {
  return `${window.location.origin}/auth/callback`;
}

export async function getSession(): Promise<Session | null> {
  const sb = getSupabase();
  if (!sb) return null;
  const { data } = await sb.auth.getSession();
  return data.session;
}

function hasUtm(params?: UtmParams): boolean {
  return Boolean(params?.utm_source || params?.utm_medium || params?.utm_campaign);
}

function stashUtmParams(utmParams?: UtmParams): void {
  if (!hasUtm(utmParams)) return;
  try {
    sessionStorage.setItem(UTM_STORAGE_KEY, JSON.stringify(utmParams));
  } catch {
    // sessionStorage may be unavailable (private mode / SSR); UTM is best-effort.
  }
}

/** Persist stashed Google-OAuth UTM into user_metadata after sign-in. */
export async function applyPendingUtmMetadata(): Promise<void> {
  let raw: string | null = null;
  try {
    raw = sessionStorage.getItem(UTM_STORAGE_KEY);
    if (raw) sessionStorage.removeItem(UTM_STORAGE_KEY);
  } catch {
    return;
  }
  if (!raw) return;

  let utm: UtmParams;
  try {
    utm = JSON.parse(raw) as UtmParams;
  } catch {
    return;
  }
  if (!hasUtm(utm)) return;

  const sb = getSupabase();
  if (!sb) return;
  const {
    data: { user },
  } = await sb.auth.getUser();
  if (!user) return;

  const meta = user.user_metadata ?? {};
  if (meta.utm_source || meta.utm_medium || meta.utm_campaign) return;

  await sb.auth.updateUser({ data: utm });
}

export async function signInWithGoogle(
  redirectTo?: string,
  utmParams?: UtmParams,
): Promise<void> {
  const sb = getSupabase();
  if (!sb) throw new Error("Supabase is not configured");
  // OAuth options have no `data` field — stash UTM and apply after callback.
  stashUtmParams(utmParams);
  const { error } = await sb.auth.signInWithOAuth({
    provider: "google",
    options: { redirectTo: redirectTo?.trim() || authCallbackUrl() },
  });
  if (error) throw error;
}

export async function signInWithEmailPassword(
  email: string,
  password: string,
): Promise<void> {
  const sb = getSupabase();
  if (!sb) throw new Error("Supabase is not configured");
  const { error } = await sb.auth.signInWithPassword({ email: email.trim(), password });
  if (error) throw error;
}

function isExistingUserSignUp(
  data: { user?: { identities?: unknown[] | null } | null; session?: Session | null },
  error: { code?: string; message?: string } | null,
): boolean {
  if (error) {
    return (
      error.code === "user_already_exists" ||
      /user already registered|already exists/i.test(error.message ?? "")
    );
  }
  return !data.session && Array.isArray(data.user?.identities) && data.user.identities.length === 0;
}

export async function continueWithEmailPassword(
  email: string,
  password: string,
  utmParams?: UtmParams,
): Promise<"sign_up" | "login"> {
  const sb = getSupabase();
  if (!sb) throw new Error("Supabase is not configured");
  const normalizedEmail = email.trim();
  const { data, error } = await sb.auth.signUp({
    email: normalizedEmail,
    password,
    options: hasUtm(utmParams) ? { data: utmParams } : undefined,
  });
  if (isExistingUserSignUp(data, error)) {
    const { error: signInError } = await sb.auth.signInWithPassword({
      email: normalizedEmail,
      password,
    });
    if (signInError) throw signInError;
    return "login";
  }
  if (error) throw error;
  if (!data.session) {
    throw new Error(
      "No password session was created. This project may require email confirmation.",
    );
  }
  return "sign_up";
}

export async function signOut(): Promise<void> {
  const sb = getSupabase();
  if (!sb) return;
  await sb.auth.signOut();
}

/** Subscribe to auth session changes (SIGNED_IN / SIGNED_OUT / TOKEN_REFRESHED). */
export function onAuthSessionChange(
  callback: (session: Session | null) => void,
): () => void {
  const sb = getSupabase();
  if (!sb) {
    callback(null);
    return () => undefined;
  }
  const { data } = sb.auth.onAuthStateChange((_event, session) => {
    callback(session);
  });
  return () => {
    data.subscription.unsubscribe();
  };
}

/** Finish a legacy email-link or OAuth redirect on /auth/callback. */
export async function exchangeAuthCode(url: string): Promise<Session | null> {
  const sb = getSupabase();
  if (!sb) return null;
  const parsed = new URL(url);
  const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ""));
  const oauthError =
    parsed.searchParams.get("error_description") ||
    parsed.searchParams.get("error") ||
    hashParams.get("error_description") ||
    hashParams.get("error");
  if (oauthError) {
    throw new Error(decodeURIComponent(oauthError.replace(/\+/g, " ")));
  }

  // detectSessionInUrl (implicit) reads #access_token=… during client init.
  const { data: existing } = await sb.auth.getSession();
  if (existing.session?.access_token) return existing.session;

  // token_hash links (custom templates) — verify without a PKCE cookie.
  const tokenHash =
    parsed.searchParams.get("token_hash") || hashParams.get("token_hash");
  const otpType = parsed.searchParams.get("type") || hashParams.get("type") || "email";
  if (tokenHash) {
    const { data, error } = await sb.auth.verifyOtp({
      token_hash: tokenHash,
      type: otpType as "email" | "magiclink",
    });
    if (error) throw error;
    return data.session;
  }

  // Rare leftover PKCE ?code= (same-browser only).
  const code = parsed.searchParams.get("code");
  if (code) {
    const { data, error } = await sb.auth.exchangeCodeForSession(code);
    if (error) {
      const msg = error.message || String(error);
      if (/pkce|verifier/i.test(msg)) {
        throw new Error(
          "This sign-in link was opened without the original browser session. Go back to signup and request a new email, then open the new link (or use Continue with Google).",
        );
      }
      throw error;
    }
    return data.session;
  }

  return null;
}
