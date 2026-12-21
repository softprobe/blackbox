/**
 * @vitest-environment happy-dom
 */
import { act, useLayoutEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsView } from "./SettingsView";
import {
  THEME_STORAGE_KEY,
  applyThemeAttribute,
  loadStoredTheme,
  saveStoredTheme,
  type ExplorerTheme,
} from "./theme";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("Explorer theme toggle and DOM persistence", () => {
  const roots: Array<{ root: Root; el: HTMLElement }> = [];

  afterEach(() => {
    while (roots.length > 0) {
      const entry = roots.pop()!;
      act(() => entry.root.unmount());
      entry.el.remove();
    }
    document.documentElement.removeAttribute("data-theme");
    document.body.removeAttribute("data-theme");
    document.body.className = "";
    localStorage.removeItem(THEME_STORAGE_KEY);
  });

  it("toggles data-theme on both document.documentElement and .spd and persists to localStorage", async () => {
    document.body.className = "spd";

    function Harness() {
      const [theme, setTheme] = useState<ExplorerTheme>(() => loadStoredTheme());
      useLayoutEffect(() => {
        applyThemeAttribute(theme);
      }, [theme]);
      return (
        <SettingsView
          theme={theme}
          onThemeChange={(next) => {
            saveStoredTheme(next);
            setTheme(next);
          }}
          dense={false}
          onDenseChange={vi.fn()}
          onShowShortcuts={vi.fn()}
          onBack={vi.fn()}
          workspace={null}
          onDeleteWorkspace={vi.fn(async () => undefined)}
          onDeleteAccount={vi.fn(async () => undefined)}
        />
      );
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push({ root, el: container });

    await act(async () => {
      root.render(<Harness />);
    });

    const buttons = [...container.querySelectorAll<HTMLButtonElement>(".seg__item")];
    const lightBtn = buttons.find((b) => b.textContent?.trim() === "Light" || b.textContent?.trim() === "浅色");
    const darkBtn = buttons.find((b) => b.textContent?.trim() === "Dark" || b.textContent?.trim() === "深色");
    const systemBtn = buttons.find((b) => b.textContent?.trim() === "System" || b.textContent?.trim() === "跟随系统");
    expect(lightBtn).toBeDefined();
    expect(darkBtn).toBeDefined();
    expect(systemBtn).toBeDefined();

    // Switch to Dark
    await act(async () => {
      darkBtn!.click();
    });
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    expect(document.body.getAttribute("data-theme")).toBe("dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(darkBtn!.getAttribute("aria-pressed")).toBe("true");

    // Switch to Light
    await act(async () => {
      lightBtn!.click();
    });
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(document.body.getAttribute("data-theme")).toBe("light");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect(lightBtn!.getAttribute("aria-pressed")).toBe("true");

    // Switch back to System
    await act(async () => {
      systemBtn!.click();
    });
    expect(document.documentElement.getAttribute("data-theme")).toBeNull();
    expect(document.body.getAttribute("data-theme")).toBeNull();
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
    expect(systemBtn!.getAttribute("aria-pressed")).toBe("true");
  });
});
