import { describe, expect, it } from "vitest";
import { folderTree, groupFiles, matchesPlan, selectFiles, titleOf, type Plan } from "./twrightLibrary";
const files = [
  "orders/lookup/shared",
  "orders/refunds/issue",
  "orders/list",
  "orders-expired/list",
  "search",
].map((path) => ({
  path: path + ".flow.md",
  markdown: '---\nname: "Keep the same expectation"\n---\n',
}));
describe("Git test library", () => {
  it("counts nested suites once and preserves cases at the root", () => {
    const root = folderTree(files);
    expect(root.count).toBe(5);
    expect(root.children.get("orders")?.count).toBe(3);
    expect(root.children.get("orders")?.children.get("lookup")?.count).toBe(1);
    expect(groupFiles(files).get("")).toEqual([files[4]]);
    expect(titleOf(files[0])).toBe("Keep the same expectation");
  });
  it("distinguishes folders by full path when collecting a suite", () => {
    expect(selectFiles(files, "all", "")).toEqual(files);
    expect(selectFiles(files, "suite", "orders")).toEqual(files.slice(0, 3));
    expect(selectFiles(files, "case", files[2].path)).toEqual([files[2]]);
    expect(selectFiles(files, "suite", "ord")).toEqual([]);
  });
  it("requires the exact source and selected file set at confirmation", () => {
    const plan: Plan = {
      repo: "org/a",
      sha: "a".repeat(40),
      ref: "main",
      scope: "all",
      path: "",
      target: "app",
      driver: "web",
      files,
    };
    expect(matchesPlan(plan, plan, files)).toBe(true);
    for (const other of [
      { repo: "org/b" },
      { sha: "b".repeat(40) },
      { ref: "test" },
      { scope: "case" as const },
      { path: "orders" },
      { files: files.slice(1) },
      { files: [files[1], ...files.slice(1)] },
    ]) {
      expect(matchesPlan({ ...plan, ...other }, plan, files)).toBe(false);
    }
  });
});
