import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { SettingsView } from "./SettingsView";

describe("SettingsView", () => {
  it("does not expose deployment-managed data source settings", () => {
    const html = renderToStaticMarkup(
      <SettingsView
        theme={null}
        onThemeChange={vi.fn()}
        dense={false}
        onDenseChange={vi.fn()}
        onShowShortcuts={vi.fn()}
        onBack={vi.fn()}
        workspace={null}
        onDeleteWorkspace={vi.fn(async () => undefined)}
        onDeleteAccount={vi.fn(async () => undefined)}
      />,
    );

    expect(html).toContain("Appearance");
    expect(html).toContain("Attribute promotions");
    expect(html).not.toContain("Data source");
    expect(html).not.toContain("Backend URL");
    expect(html).not.toContain("API base");
    expect(html).not.toContain("API key");
  });

  it("renders Workspace Ingestion Keys for an active workspace without saying API key", () => {
    const html = renderToStaticMarkup(
      <SettingsView
        theme={null}
        onThemeChange={vi.fn()}
        dense={false}
        onDenseChange={vi.fn()}
        onShowShortcuts={vi.fn()}
        onBack={vi.fn()}
        workspace={{
          id: "11111111-1111-4111-8111-111111111111",
          name: "Primary",
          initials: "P",
          role: "owner",
          status: "active",
        }}
        onDeleteWorkspace={vi.fn(async () => undefined)}
        onDeleteAccount={vi.fn(async () => undefined)}
      />,
    );

    expect(html).toContain("Workspace Ingestion Keys");
    expect(html).not.toContain("API key");
  });
});
