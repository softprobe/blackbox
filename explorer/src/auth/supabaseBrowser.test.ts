import { beforeEach, describe, expect, it, vi } from "vitest";

const signInWithOtp = vi.fn(async () => ({ data: {}, error: null }));
const signInWithPassword = vi.fn(async () => ({ data: { session: { access_token: "test-access" } }, error: null }));
const signUp = vi.fn(async () => ({ data: { session: { access_token: "test-access" } }, error: null }));
const signInWithOAuth = vi.fn(async () => ({ error: null }));
const getSession = vi.fn(async () => ({ data: { session: null } }));
const getUser = vi.fn(async () => ({ data: { user: null } }));
const updateUser = vi.fn(async () => ({ data: { user: null }, error: null }));
const verifyOtp = vi.fn(async () => ({ data: { session: null }, error: null }));
const exchangeCodeForSession = vi.fn(async () => ({
  data: { session: null },
  error: null,
}));

const sessionStore = new Map<string, string>();

vi.mock("@supabase/supabase-js", () => ({
  createClient: (_url: string, _key: string, options: { auth?: { flowType?: string; detectSessionInUrl?: boolean } }) => {
    expect(options.auth?.flowType).toBe("implicit");
    expect(options.auth?.detectSessionInUrl).toBe(true);
    return {
      auth: {
        signInWithOtp,
        signInWithPassword,
        signUp,
        signInWithOAuth,
        getSession,
        getUser,
        updateUser,
        verifyOtp,
        exchangeCodeForSession,
        onAuthStateChange: () => ({
          data: { subscription: { unsubscribe: () => undefined } },
        }),
        signOut: async () => undefined,
      },
    };
  },
}));

describe("supabaseBrowser auth", () => {
  beforeEach(() => {
    vi.resetModules();
    signInWithOtp.mockClear();
    signInWithPassword.mockReset();
    signInWithPassword.mockResolvedValue({ data: { session: { access_token: "test-access" } }, error: null });
    signUp.mockReset();
    signUp.mockResolvedValue({ data: { session: { access_token: "test-access" } }, error: null });
    signInWithOAuth.mockClear();
    getSession.mockReset();
    getSession.mockResolvedValue({ data: { session: null } });
    getUser.mockReset();
    getUser.mockResolvedValue({ data: { user: null } });
    updateUser.mockClear();
    verifyOtp.mockClear();
    exchangeCodeForSession.mockClear();
    sessionStore.clear();
    import.meta.env.VITE_SUPABASE_URL = "https://example.supabase.co";
    import.meta.env.VITE_SUPABASE_ANON_KEY = "anon-test-key";
    vi.stubGlobal("window", {
      location: { origin: "https://explorer.softprobe.ai" },
    });
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => sessionStore.get(key) ?? null,
      setItem: (key: string, value: string) => {
        sessionStore.set(key, value);
      },
      removeItem: (key: string) => {
        sessionStore.delete(key);
      },
    });
  });

  it("signs in with a normalized email and password", async () => {
    const { signInWithEmailPassword } = await import("./supabaseBrowser");
    await signInWithEmailPassword(" lc@softprobe.ai ", "correct horse battery staple");
    expect(signInWithPassword).toHaveBeenCalledWith({
      email: "lc@softprobe.ai",
      password: "correct horse battery staple",
    });
  });

  it("creates a password account and preserves UTM metadata", async () => {
    const { continueWithEmailPassword } = await import("./supabaseBrowser");
    await continueWithEmailPassword(" lc@softprobe.ai ", "correct horse battery staple", {
      utm_source: "newsletter",
      utm_medium: "email",
      utm_campaign: "launch",
    });
    expect(signUp).toHaveBeenCalledWith({
      email: "lc@softprobe.ai",
      password: "correct horse battery staple",
      options: { data: {
        utm_source: "newsletter",
        utm_medium: "email",
        utm_campaign: "launch",
      } },
    });
    expect(signInWithPassword).not.toHaveBeenCalled();
  });

  it("automatically logs in when sign-up reports user_already_exists", async () => {
    signUp.mockResolvedValueOnce({
      data: { user: null, session: null },
      error: { code: "user_already_exists", message: "User already registered" },
    } as never);
    const { continueWithEmailPassword } = await import("./supabaseBrowser");
    await continueWithEmailPassword(" lc@softprobe.ai ", "correct horse battery staple");
    expect(signInWithPassword).toHaveBeenCalledWith({
      email: "lc@softprobe.ai",
      password: "correct horse battery staple",
    });
  });

  it("automatically logs in when sign-up returns empty identities without a session", async () => {
    signUp.mockResolvedValueOnce({
      data: { user: { id: "u1", identities: [] }, session: null },
      error: null,
    } as never);
    const { continueWithEmailPassword } = await import("./supabaseBrowser");
    await continueWithEmailPassword("lc@softprobe.ai", "correct horse battery staple");
    expect(signInWithPassword).toHaveBeenCalledWith({
      email: "lc@softprobe.ai",
      password: "correct horse battery staple",
    });
  });

  it("surfaces sign-in error when an existing user enters the wrong password", async () => {
    signUp.mockResolvedValueOnce({
      data: { user: null, session: null },
      error: { code: "user_already_exists", message: "User already registered" },
    } as never);
    signInWithPassword.mockResolvedValueOnce({
      data: { session: null },
      error: new Error("Invalid login credentials"),
    } as never);
    const { continueWithEmailPassword } = await import("./supabaseBrowser");
    await expect(continueWithEmailPassword("lc@softprobe.ai", "wrong-password"))
      .rejects.toThrow("Invalid login credentials");
  });

  it("rejects sign-ups when the project would send an email confirmation", async () => {
    signUp.mockResolvedValueOnce({
      data: { user: { id: "u1", identities: [{ id: "id-1" }] }, session: null },
      error: null,
    } as never);
    const { continueWithEmailPassword } = await import("./supabaseBrowser");
    await expect(continueWithEmailPassword("lc@softprobe.ai", "correct horse battery staple"))
      .rejects.toThrow(/may require email confirmation/);
    expect(signInWithPassword).not.toHaveBeenCalled();
  });

  it("propagates non-duplicate sign-up errors without falling back to sign-in", async () => {
    signUp.mockResolvedValueOnce({
      data: { user: null, session: null },
      error: new Error("Password should be at least 8 characters"),
    } as never);
    const { continueWithEmailPassword } = await import("./supabaseBrowser");
    await expect(continueWithEmailPassword("lc@softprobe.ai", "short"))
      .rejects.toThrow("Password should be at least 8 characters");
    expect(signInWithPassword).not.toHaveBeenCalled();
  });

  it("does not sign in if Supabase returns an auth error", async () => {
    signInWithPassword.mockResolvedValueOnce({
      data: { session: null },
      error: new Error("invalid credentials"),
    } as never);
    const { signInWithEmailPassword } = await import("./supabaseBrowser");
    await expect(signInWithEmailPassword("lc@softprobe.ai", "wrong"))
      .rejects.toThrow("invalid credentials");
  });

  it("does not send a Supabase magic link from email password sign-in", async () => {
    const { signInWithEmailPassword } = await import("./supabaseBrowser");
    await signInWithEmailPassword("lc@softprobe.ai", "password");
    expect(signInWithOtp).not.toHaveBeenCalled();
  });

  it("stashes UTM for Google OAuth and applies it after callback", async () => {
    getUser.mockResolvedValue({
      data: {
        user: {
          id: "u1",
          user_metadata: {},
        },
      },
    });
    const { signInWithGoogle, applyPendingUtmMetadata } = await import("./supabaseBrowser");
    await signInWithGoogle(undefined, {
      utm_source: "ads",
      utm_campaign: "spring",
    });
    expect(signInWithOAuth).toHaveBeenCalledWith({
      provider: "google",
      options: { redirectTo: "https://explorer.softprobe.ai/auth/callback" },
    });
    expect(sessionStore.get("sp_signup_utm")).toContain("ads");

    await applyPendingUtmMetadata();
    expect(updateUser).toHaveBeenCalledWith({
      data: { utm_source: "ads", utm_campaign: "spring" },
    });
    expect(sessionStore.has("sp_signup_utm")).toBe(false);
  });

  it("finishes callback from an already-detected implicit session", async () => {
    getSession.mockResolvedValue({
      data: { session: { access_token: "from-hash" } },
    });
    const { exchangeAuthCode } = await import("./supabaseBrowser");
    const session = await exchangeAuthCode(
      "https://explorer.softprobe.ai/auth/callback#access_token=x&type=magiclink",
    );
    expect(session?.access_token).toBe("from-hash");
    expect(exchangeCodeForSession).not.toHaveBeenCalled();
  });
});
