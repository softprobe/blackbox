import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { SignupView } from "./SignupView";

describe("SignupView", () => {
  beforeEach(() => {
    vi.stubGlobal("window", {
      location: { origin: "https://explorer.softprobe.ai", search: "" },
    });
  });

  it("renders a unified email/password form without a signup/login mode switch", () => {
    const html = renderToStaticMarkup(<SignupView onReady={vi.fn()} />);

    expect(html).toContain("Continue to Softprobe");
    expect(html).toContain("Work email");
    expect(html).toContain("Password");
    expect(html).toContain(">Continue</button>");
    expect(html).not.toContain("signup-mode-switch");
    expect(html).not.toContain("Already have an account?");
    expect(html).not.toContain("Create account");
  });

  it("renders invitation copy with the unified form", () => {
    const html = renderToStaticMarkup(
      <SignupView initialStage="invitation" inviteToken="tok-1" onReady={vi.fn()} />,
    );

    expect(html).toContain("You’re invited to join a workspace");
    expect(html).toContain(">Continue</button>");
    expect(html).not.toContain("signup-mode-switch");
  });
});
