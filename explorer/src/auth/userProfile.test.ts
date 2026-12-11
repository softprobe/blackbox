import { describe, expect, it } from "vitest";

import { toUserProfileView } from "./userProfile";

describe("toUserProfileView", () => {
  it("uses the Supabase display name and derives initials", () => {
    expect(
      toUserProfileView({
        email: "alex@example.com",
        user_metadata: { full_name: "Alex Morgan" },
      }),
    ).toEqual({ name: "Alex Morgan", email: "alex@example.com", initials: "AM" });
  });

  it("falls back to the email prefix when profile metadata is missing", () => {
    expect(
      toUserProfileView({ email: "alex@example.com", user_metadata: {} }),
    ).toEqual({ name: "alex", email: "alex@example.com", initials: "AL" });
  });

  it("uses a neutral label when both profile metadata and email are missing", () => {
    expect(toUserProfileView({ email: null, user_metadata: {} })).toEqual({
      name: "Account",
      email: "",
      initials: "AC",
    });
  });
});
