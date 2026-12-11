import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Topbar } from "./Topbar";

describe("Topbar", () => {
  it("keeps sign out and the breadcrumb without the Live or help controls", () => {
    const html = renderToStaticMarkup(
      <Topbar
        crumb="Sessions"
        workspaceName="MyWorkspace"
        onSignOut={() => undefined}
      />,
    );

    expect(html).toContain("MyWorkspace");
    expect(html).toContain("Sessions");
    expect(html).toContain("Sign out");
    expect(html).not.toContain("Live");
    expect(html).not.toContain("Keyboard shortcuts (?)");
    expect(html).not.toContain(">?</span>");
  });
});
