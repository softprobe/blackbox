import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { Sidebar } from "./Sidebar";

const shared = {
  activeScreen: "sessions" as const,
  onNavigate: vi.fn(),
  workspace: {
    id: "workspace-1",
    name: "Northwind",
    status: "active",
    initials: "NW",
    role: "owner" as const,
  },
  userProfile: {
    name: "Alex Morgan",
    email: "alex@example.com",
    initials: "AM",
  },
  onSelectWorkspace: vi.fn(async () => undefined),
};

describe("Sidebar account and workspace popover", () => {
  it("shows the account and current workspace profiles with membership choices", () => {
    const html = renderToStaticMarkup(
      <Sidebar
        {...shared}
        workspaces={[
          { ...shared.workspace },
          { id: "workspace-2", name: "Contoso", status: "active", initials: "CO", role: "member" },
        ]}
      />,
    );

    expect(html).toContain('popover="auto"');
    expect(html).toContain("Alex Morgan");
    expect(html).toContain("alex@example.com");
    expect(html).toContain("Current workspace");
    expect(html).toContain("owner");
    expect(html).toContain("Switch workspace");
    expect(html).toContain('data-workspace-id="workspace-2"');
    expect(html).toContain('aria-current="true"');
    expect(html).toContain("Contoso");
  });

  it("keeps the profile popover available when the user has one workspace", () => {
    const html = renderToStaticMarkup(
      <Sidebar
        {...shared}
        workspaces={[{ id: "workspace-1", name: "Northwind", status: "active", initials: "NW" }]}
      />,
    );

    expect(html).toContain('popover="auto"');
    expect(html).toContain("Alex Morgan");
    expect(html).toContain("Northwind");
    expect(html).not.toContain("Switch workspace</h3>");
  });
});

describe("Sidebar primary navigation", () => {
  it("places SQL after Sessions and before Traces", () => {
    const html = renderToStaticMarkup(<Sidebar {...shared} activeScreen="sql" />);
    expect(html.indexOf(">Sessions</span>")).toBeLessThan(html.indexOf(">SQL</span>"));
    expect(html.indexOf(">SQL</span>")).toBeLessThan(html.indexOf(">Traces</span>"));
    expect(html).toContain('aria-label="SQL"');
    expect(html).toContain('aria-current="page"');
  });

  it("places Blackbox MCP after Integrations and before Members", () => {
    const html = renderToStaticMarkup(
      <Sidebar {...shared} activeScreen="blackbox-mcp" />,
    );
    expect(html.indexOf(">Integrations</span>")).toBeLessThan(html.indexOf(">Blackbox MCP</span>"));
    expect(html.indexOf(">Blackbox MCP</span>")).toBeLessThan(html.indexOf(">Members</span>"));
    expect(html).toContain('aria-label="Blackbox MCP"');
    expect(html).toContain('aria-current="page"');
  });
});
