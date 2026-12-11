import { describe, expect, it } from "vitest";

import { toWorkspaceView } from "./workspaceView";

describe("toWorkspaceView", () => {
  it("maps workspace rows to labels", () => {
    const view = toWorkspaceView({
      id: "11111111-1111-4111-8111-111111111111",
      name: "Acme Financial",
      status: "active",
    });
    expect(view).toMatchObject({
      id: "11111111-1111-4111-8111-111111111111",
      name: "Acme Financial",
      initials: "AF",
    });
  });
});
