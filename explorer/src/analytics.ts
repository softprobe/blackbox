/**
 * Hosted-production Google Analytics 4 (GA4) instrumentation for Softprobe Explorer.
 *
 * Security & self-hosted boundary:
 * - Strictly gated to `blackbox.softprobe.ai` at runtime so localhost, staging,
 *   CI E2E runs, and self-hosted / on-prem Blackbox deployments never load
 *   `gtag.js` or transmit any network traffic to Google.
 * - Never sends PII (no emails, workspace names, agent names, or trace data).
 */

export const HOSTED_PRODUCTION_HOSTNAME = "blackbox.softprobe.ai";
export const DEFAULT_GA_MEASUREMENT_ID = "G-39VEE700YL";

const GTAG_SCRIPT_ATTR = "data-softprobe-ga4";
const SIGNUP_TRACKED_PREFIX = "sp_ga_signup_tracked:";
const FIRST_TRACE_TRACKED_PREFIX = "sp_ga_first_trace_tracked:";
const PENDING_AUTH_STORAGE_KEY = "sp_ga_pending_auth";

/**
 * Window after `user.created_at` during which an OAuth/magic-link callback is
 * classified as a brand-new `sign_up` rather than a returning `login`.
 */
export const NEW_USER_WINDOW_MS = 120_000;
const SAME_INSTANT_SIGNIN_WINDOW_MS = 10_000;

export type AuthMethod = "google" | "email";
export type AuthOutcome = "sign_up" | "login";

export type AnalyticsEventParams = Record<string, string | number | boolean | undefined>;

export type AuthUserLike = {
  id?: string | null;
  created_at?: string | null;
  last_sign_in_at?: string | null;
  app_metadata?: { provider?: unknown } | null;
};

export type AuthSessionLike = {
  access_token?: string | null;
  user?: AuthUserLike | null;
};

type GtagFn = (...args: unknown[]) => void;

type AnalyticsWindow = {
  location?: { hostname?: string };
  dataLayer?: unknown[];
  gtag?: GtagFn;
  document?: Document;
  localStorage?: Storage;
  sessionStorage?: Storage;
};

type AnalyticsEnv = {
  measurementId?: string;
  hostname?: string;
  win?: AnalyticsWindow;
};

type PendingAuthEvent = {
  outcome: AuthOutcome;
  method: AuthMethod;
};

const trackedAuthTokens = new Set<string>();
let initializedMeasurementId: string | null = null;

function defaultWindow(): AnalyticsWindow | undefined {
  return typeof window !== "undefined" ? (window as unknown as AnalyticsWindow) : undefined;
}

function configuredEnvMeasurementId(): string | undefined {
  try {
    return import.meta.env?.VITE_GA_MEASUREMENT_ID;
  } catch {
    return undefined;
  }
}

export function normalizeMeasurementId(raw: string | undefined): string | null {
  if (raw === undefined) return DEFAULT_GA_MEASUREMENT_ID;
  const trimmed = raw.trim();
  if (!trimmed || /^(off|false|none|0)$/i.test(trimmed)) return null;
  if (!/^G-[A-Z0-9]+$/i.test(trimmed)) return null;
  return trimmed;
}

/**
 * Returns the active GA4 Measurement ID only on hosted production (`blackbox.softprobe.ai`).
 * Returns `null` on localhost, staging, CI, and self-hosted/on-prem hosts.
 */
export function resolveAnalyticsMeasurementId(env: AnalyticsEnv = {}): string | null {
  const win = env.win ?? defaultWindow();
  const hostname = (env.hostname ?? win?.location?.hostname ?? "").trim().toLowerCase();
  if (hostname !== HOSTED_PRODUCTION_HOSTNAME) return null;
  const rawId = env.measurementId !== undefined ? env.measurementId : configuredEnvMeasurementId();
  return normalizeMeasurementId(rawId);
}

/**
 * Idempotently initializes `gtag.js` on hosted production.
 * Safe no-op everywhere else.
 */
export function initAnalytics(env: AnalyticsEnv = {}): boolean {
  const win = env.win ?? defaultWindow();
  const measurementId = resolveAnalyticsMeasurementId(env);
  if (!win || !measurementId) return false;

  if (!Array.isArray(win.dataLayer)) {
    win.dataLayer = [];
  }
  if (typeof win.gtag !== "function") {
    const dataLayer = win.dataLayer;
    // gtag.js only processes `Arguments` objects pushed to dataLayer, not plain Arrays.
    win.gtag = function gtag() {
      // eslint-disable-next-line prefer-rest-params
      dataLayer.push(arguments);
    };
  }

  if (initializedMeasurementId === measurementId) {
    return true;
  }

  const doc = win.document;
  if (doc?.head) {
    const existing = doc.querySelector(`script[${GTAG_SCRIPT_ATTR}="${measurementId}"]`);
    if (!existing) {
      const script = doc.createElement("script");
      script.async = true;
      script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(measurementId)}`;
      script.setAttribute(GTAG_SCRIPT_ATTR, measurementId);
      doc.head.appendChild(script);
    }
  }

  win.gtag("js", new Date());
  win.gtag("config", measurementId, {
    cookie_domain: "auto",
    send_page_view: true,
  });
  initializedMeasurementId = measurementId;
  return true;
}

function sanitizeParams(params?: AnalyticsEventParams): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (!params) return out;
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      out[key] = value;
    }
  }
  return out;
}

export function trackEvent(
  eventName: string,
  params?: AnalyticsEventParams,
  env: AnalyticsEnv = {},
): boolean {
  try {
    const win = env.win ?? defaultWindow();
    if (!initAnalytics(env) || !win?.gtag) return false;
    win.gtag("event", eventName, sanitizeParams(params));
    return true;
  } catch {
    return false;
  }
}

export function stashPendingAuthEvent(
  outcome: AuthOutcome,
  method: AuthMethod,
  storage?: Storage,
): void {
  try {
    const target = storage ?? defaultWindow()?.sessionStorage;
    target?.setItem(PENDING_AUTH_STORAGE_KEY, JSON.stringify({ outcome, method }));
  } catch {
    // sessionStorage may be unavailable in private browsing; analytics is best-effort.
  }
}

export function consumePendingAuthEvent(storage?: Storage): PendingAuthEvent | null {
  try {
    const target = storage ?? defaultWindow()?.sessionStorage;
    const raw = target?.getItem(PENDING_AUTH_STORAGE_KEY);
    if (!raw) return null;
    target?.removeItem(PENDING_AUTH_STORAGE_KEY);
    const parsed = JSON.parse(raw) as Partial<PendingAuthEvent>;
    if (
      (parsed.outcome === "sign_up" || parsed.outcome === "login") &&
      (parsed.method === "google" || parsed.method === "email")
    ) {
      return { outcome: parsed.outcome, method: parsed.method };
    }
    return null;
  } catch {
    return null;
  }
}

export function inferAuthMethod(user: AuthUserLike | null | undefined): AuthMethod {
  const provider =
    typeof user?.app_metadata?.provider === "string"
      ? user.app_metadata.provider.trim().toLowerCase()
      : "";
  return provider === "google" ? "google" : "email";
}

export function classifyAuthOutcome(
  user: AuthUserLike | null | undefined,
  nowMs: number = Date.now(),
): AuthOutcome {
  const createdMs = user?.created_at ? Date.parse(user.created_at) : Number.NaN;
  if (!Number.isFinite(createdMs)) return "login";

  if (nowMs - createdMs >= -SAME_INSTANT_SIGNIN_WINDOW_MS && nowMs - createdMs <= NEW_USER_WINDOW_MS) {
    return "sign_up";
  }

  const lastSignInMs = user?.last_sign_in_at ? Date.parse(user.last_sign_in_at) : Number.NaN;
  if (Number.isFinite(lastSignInMs) && Math.abs(lastSignInMs - createdMs) <= SAME_INSTANT_SIGNIN_WINDOW_MS) {
    return "sign_up";
  }

  return "login";
}

function hasStorageFlag(storage: Storage | undefined, key: string): boolean {
  try {
    return storage?.getItem(key) === "1";
  } catch {
    return false;
  }
}

function setStorageFlag(storage: Storage | undefined, key: string): void {
  try {
    storage?.setItem(key, "1");
  } catch {
    // ignore storage errors
  }
}

/**
 * Records either `sign_up` or `login` when `/auth/callback` finishes.
 * Deduplicates per-token (React StrictMode / rerender safe) and per-user for `sign_up`.
 */
export function trackAuthCompletion(
  session: AuthSessionLike | null | undefined,
  options: { invite?: boolean; nowMs?: number; env?: AnalyticsEnv } = {},
): AuthOutcome | null {
  const token = session?.access_token?.trim();
  if (!token) return null;
  if (trackedAuthTokens.has(token)) return null;
  trackedAuthTokens.add(token);

  const win = options.env?.win ?? defaultWindow();
  const pending = consumePendingAuthEvent(win?.sessionStorage);
  const method: AuthMethod = pending?.method ?? inferAuthMethod(session?.user);
  let outcome: AuthOutcome =
    pending?.outcome ?? classifyAuthOutcome(session?.user, options.nowMs ?? Date.now());

  const userId = session?.user?.id?.trim();
  if (outcome === "sign_up" && userId) {
    const signupKey = `${SIGNUP_TRACKED_PREFIX}${userId}`;
    if (hasStorageFlag(win?.localStorage, signupKey)) {
      outcome = "login";
    } else {
      setStorageFlag(win?.localStorage, signupKey);
    }
  }

  const sent = trackEvent(
    outcome,
    {
      method,
      is_invite: Boolean(options.invite),
    },
    options.env,
  );
  return sent ? outcome : null;
}

export function trackWorkspaceCreated(env: AnalyticsEnv = {}): boolean {
  return trackEvent("workspace_created", undefined, env);
}

export function trackAgentCreated(
  params: { framework: string; environment: string },
  env: AnalyticsEnv = {},
): boolean {
  return trackEvent(
    "agent_created",
    {
      framework: params.framework,
      environment: params.environment,
    },
    env,
  );
}

export function trackFirstTraceReceived(
  params: { workspaceId: string; agentId: string; framework: string; environment: string },
  env: AnalyticsEnv = {},
): boolean {
  const win = env.win ?? defaultWindow();
  const dedupeKey = `${FIRST_TRACE_TRACKED_PREFIX}${params.workspaceId}:${params.agentId}`;
  if (hasStorageFlag(win?.localStorage, dedupeKey)) {
    return false;
  }
  const sent = trackEvent(
    "first_trace_received",
    {
      framework: params.framework,
      environment: params.environment,
    },
    env,
  );
  if (sent) {
    setStorageFlag(win?.localStorage, dedupeKey);
  }
  return sent;
}

/** Test-only helper to reset module-level singleton state between unit tests. */
export function _resetAnalyticsForTests(): void {
  initializedMeasurementId = null;
  trackedAuthTokens.clear();
}
