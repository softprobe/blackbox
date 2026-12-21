// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LangProvider } from "./i18n";
import { SettingsView } from "./SettingsView";
import { Topbar } from "./Topbar";
import { Sidebar } from "./Sidebar";
import { SignupView } from "./SignupView";

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function mount(node: React.ReactNode): HTMLDivElement {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(node);
  });
  return host;
}

function findButtonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const btn = [...container.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === text,
  );
  if (!btn) throw new Error(`Button "${text}" not found`);
  return btn;
}

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  host?.remove();
  host = null;
  window.localStorage.clear();
});

describe("Explorer EN/ZH live language switching via Settings", () => {
  it("switches Topbar, Sidebar, and Settings between English and Chinese while keeping switcher only in Settings", () => {
    window.localStorage.setItem("softprobe.explorer.lang.v1", "en");
    const el = mount(
      <LangProvider>
        <Topbar crumb="Integrations" workspaceName="Local" onSignOut={() => {}} />
        <Sidebar activeScreen="integrations" onNavigate={() => {}} findingsCount={2} />
        <SettingsView
          theme={null}
          onThemeChange={() => {}}
          dense={false}
          onDenseChange={() => {}}
          onShowShortcuts={() => {}}
          onBack={() => {}}
          workspace={null}
          onDeleteWorkspace={async () => {}}
          onDeleteAccount={async () => {}}
        />
      </LangProvider>,
    );

    // Topbar stays uncluttered without a language toggle
    const topbar = el.querySelector(".product-topbar")!;
    expect(topbar.textContent).not.toContain("中文");

    const zhBtn = findButtonByText(el, "中文");
    const enBtn = findButtonByText(el, "English");
    expect(enBtn.getAttribute("aria-pressed")).toBe("true");
    expect(zhBtn.getAttribute("aria-pressed")).toBe("false");
    expect(el.textContent).toContain("Sign out");
    expect(el.textContent).toContain("Findings");
    expect(el.textContent).toContain("Policies");
    expect(el.textContent).toContain("Integrations");
    expect(document.documentElement.lang).toBe("en");

    // Switch to Chinese from Settings
    act(() => {
      zhBtn.click();
    });
    expect(zhBtn.getAttribute("aria-pressed")).toBe("true");
    expect(enBtn.getAttribute("aria-pressed")).toBe("false");
    expect(el.textContent).toContain("退出登录");
    expect(el.textContent).toContain("风险发现");
    expect(el.textContent).toContain("合规策略");
    expect(el.textContent).toContain("集成管理");
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(window.localStorage.getItem("softprobe.explorer.lang.v1")).toBe("zh");

    // Switch back to English
    act(() => {
      enBtn.click();
    });
    expect(el.textContent).toContain("Sign out");
    expect(el.textContent).toContain("Integrations");
    expect(document.documentElement.lang).toBe("en");
    expect(window.localStorage.getItem("softprobe.explorer.lang.v1")).toBe("en");
  });

  it("renders SignupView in Chinese when persisted lang is zh", () => {
    window.localStorage.setItem("softprobe.explorer.lang.v1", "zh");
    const el = mount(
      <LangProvider>
        <SignupView onReady={vi.fn()} />
      </LangProvider>,
    );

    expect(el.textContent).toContain("登录或注册 Softprobe");
    expect(el.textContent).toContain("使用 Google 账号继续");
  });
});
