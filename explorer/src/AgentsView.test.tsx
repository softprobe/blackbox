/**
 * @vitest-environment happy-dom
 */
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentsView } from "./AgentsView";
import type { AgentRecord } from "./productData";
import {
  loadAgentsForWorkspace,
  mergeWorkspaceAgents,
  preserveAgentCaptureOnUpdate,
  runGuardedAgentsLoad,
} from "./workspaceAgents";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("workspaceAgents + AgentsView telemetry discovery", () => {
  const roots: Array<{ root: Root; el: HTMLElement }> = [];

  afterEach(() => {
    while (roots.length > 0) {
      const entry = roots.pop()!;
      act(() => entry.root.unmount());
      entry.el.remove();
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("merges registered PG17 agents with telemetry-discovered agents and promotes observed agents to receiving", () => {
    const registered: AgentRecord[] = [
      {
        id: "grpc-order-agent",
        name: "gRPC Order Agent",
        framework: "OpenTelemetry",
        environment: "production",
        capture: "setup-required",
        lastCapture: null,
        slack: null,
      },
      {
        id: "paused-agent",
        name: "Disconnected Agent",
        framework: "LangChain",
        environment: "production",
        capture: "disconnected",
        lastCapture: null,
        slack: null,
      },
      {
        id: "idle-agent",
        name: "Idle Agent",
        framework: "OpenAI",
        environment: "production",
        capture: "setup-required",
        lastCapture: null,
        slack: null,
      },
    ];

    const merged = mergeWorkspaceAgents(registered, [
      "gRPC Order Agent",
      "Disconnected Agent",
      "pi",
      "opencode-e2e",
      "LangChain",
      "Travel Web App",
    ]);

    expect(merged.map((a) => a.name)).toEqual([
      "gRPC Order Agent",
      "Disconnected Agent",
      "Idle Agent",
      "pi",
      "opencode-e2e",
      "LangChain",
      "Travel Web App",
    ]);
    expect(merged.find((a) => a.id === "grpc-order-agent")?.capture).toBe("receiving");
    expect(merged.find((a) => a.id === "paused-agent")?.capture).toBe("disconnected");
    expect(merged.find((a) => a.id === "idle-agent")?.capture).toBe("setup-required");
    expect(merged.find((a) => a.name === "pi")?.capture).toBe("receiving");
    expect(merged.find((a) => a.name === "Travel Web App")?.framework).toBe("Telemetry");
  });

  it("preserves telemetry-discovered agents and Receiving data status across AgentsView mount and refresh", async () => {
    const wsId = "00000000-0000-4000-8000-000000000001";
    const registered: AgentRecord[] = [
      {
        id: "grpc-order-agent",
        name: "gRPC Order Agent",
        framework: "OpenTelemetry",
        environment: "production",
        capture: "setup-required",
        lastCapture: null,
        slack: null,
      },
      {
        id: "idle-agent",
        name: "Idle Agent",
        framework: "Custom",
        environment: "production",
        capture: "setup-required",
        lastCapture: null,
        slack: null,
      },
    ];
    const telemetryTags = ["gRPC Order Agent", "pi", "opencode-e2e", "LangChain", "Travel Web App"];

    // Stub global fetch used by AgentsView's policies + Slack status effects.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/ops/policies")) {
          return new Response(JSON.stringify({ policies: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (url.includes("/api/integrations/slack")) {
          return new Response(JSON.stringify({ status: "disconnected" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      }),
    );

    const loadMerged = () =>
      loadAgentsForWorkspace(wsId, {
        loadConfigFn: () => ({ baseUrl: "http://127.0.0.1:8787", softprobeApiKey: "" }),
        fetchAgentsFn: async () => registered,
        listTagValuesFn: async (_cfg, tag) => (tag === "agent.name" ? telemetryTags : []),
      });

    const initialAgents = await loadMerged();

    function Harness() {
      const [agents, setAgents] = useState<AgentRecord[]>(initialAgents);
      return (
        <AgentsView
          agents={agents}
          workspaceId={wsId}
          onUpdateAgents={setAgents}
          onRefreshAgents={async () => {
            setAgents(await loadMerged());
          }}
          onConnectAgent={() => undefined}
        />
      );
    }

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push({ root, el: container });

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
    });

    const rows = [...container.querySelectorAll(".agent-row")];
    expect(rows).toHaveLength(6);
    const text = container.textContent ?? "";
    expect(text).toContain("pi");
    expect(text).toContain("opencode-e2e");
    expect(text).toContain("LangChain");
    expect(text).toContain("Travel Web App");

    const grpcRow = rows.find((row) => row.textContent?.includes("gRPC Order Agent"));
    expect(grpcRow?.textContent).toContain("Receiving data");
    expect(grpcRow?.textContent).not.toContain("Awaiting Session");

    const idleRow = rows.find((row) => row.textContent?.includes("Idle Agent"));
    expect(idleRow?.textContent).toContain("Awaiting Session");
  });

  it("preserves receiving capture status when agent metadata is updated in PG17", () => {
    const prev: AgentRecord = {
      id: "grpc-order-agent",
      name: "gRPC Order Agent",
      framework: "OpenTelemetry",
      environment: "production",
      capture: "receiving",
      lastCapture: null,
      slack: null,
    };
    const dbUpdated: AgentRecord = {
      ...prev,
      capture: "setup-required",
      slack: "C123",
    };
    expect(preserveAgentCaptureOnUpdate(prev, dbUpdated)).toMatchObject({
      capture: "receiving",
      slack: "C123",
    });
    expect(
      preserveAgentCaptureOnUpdate(prev, { ...prev, capture: "disconnected" }).capture,
    ).toBe("disconnected");
  });

  it("preserves previously discovered telemetry agents and receiving status when Tempo tag queries transiently fail", async () => {
    const wsId = "00000000-0000-4000-8000-000000000001";
    const registered: AgentRecord[] = [
      {
        id: "grpc-order-agent",
        name: "gRPC Order Agent",
        framework: "OpenTelemetry",
        environment: "production",
        capture: "setup-required",
        lastCapture: null,
        slack: null,
      },
    ];
    const previousAgents: AgentRecord[] = [
      { ...registered[0]!, capture: "receiving" },
      {
        id: "pi",
        name: "pi",
        framework: "Telemetry",
        environment: "production",
        capture: "receiving",
        lastCapture: null,
        slack: null,
      },
    ];

    // Transient Tempo 502 on agent.name tag query -> must preserve prior telemetry agents + receiving status.
    const degradedList = await loadAgentsForWorkspace(wsId, {
      loadConfigFn: () => ({ baseUrl: "http://127.0.0.1:8787", softprobeApiKey: "" }),
      fetchAgentsFn: async () => registered,
      listTagValuesFn: async (_cfg, tag) => {
        if (tag === "agent.name") throw new Error("502 Bad Gateway");
        return [];
      },
      previousAgents,
    });
    expect(degradedList.map((a) => a.name)).toEqual(["gRPC Order Agent", "pi"]);
    expect(degradedList.find((a) => a.id === "grpc-order-agent")?.capture).toBe("receiving");
    expect(degradedList.find((a) => a.name === "pi")?.capture).toBe("receiving");

    // When both Tempo tag queries succeed cleanly with empty lists, stale telemetry-only agents are not retained forever.
    const healthyEmpty = await loadAgentsForWorkspace(wsId, {
      loadConfigFn: () => ({ baseUrl: "http://127.0.0.1:8787", softprobeApiKey: "" }),
      fetchAgentsFn: async () => registered,
      listTagValuesFn: async () => [],
      previousAgents,
    });
    expect(healthyEmpty.map((a) => a.name)).toEqual(["gRPC Order Agent"]);
    expect(healthyEmpty[0]?.capture).toBe("setup-required");
  });

  it("ignores older out-of-order in-flight agent refreshes after a newer refresh, local mutation, or workspace switch", async () => {
    const wsA = "00000000-0000-4000-8000-000000000001";
    const wsB = "11111111-1111-4111-8111-111111111111";
    const seqRef = { current: 0 };
    const activeWorkspaceIdRef: { current: string | null } = { current: wsA };
    const agentsRef: { current: AgentRecord[] } = { current: [] };
    const agentsWorkspaceIdRef: { current: string | null } = { current: wsA };

    let currentState: AgentRecord[] = [];
    let lastError: unknown = null;

    let resolveSlowRefresh!: (agents: AgentRecord[]) => void;
    let resolveFastRefresh!: (agents: AgentRecord[]) => void;

    const slowPromise = runGuardedAgentsLoad({
      workspaceId: wsA,
      seqRef,
      activeWorkspaceIdRef,
      agentsRef,
      agentsWorkspaceIdRef,
      loadFn: () =>
        new Promise<AgentRecord[]>((resolve) => {
          resolveSlowRefresh = resolve;
        }),
      onSuccess: (list) => {
        currentState = list;
      },
      onError: (err) => {
        lastError = err;
      },
    });

    const fastPromise = runGuardedAgentsLoad({
      workspaceId: wsA,
      seqRef,
      activeWorkspaceIdRef,
      agentsRef,
      agentsWorkspaceIdRef,
      loadFn: () =>
        new Promise<AgentRecord[]>((resolve) => {
          resolveFastRefresh = resolve;
        }),
      onSuccess: (list) => {
        currentState = list;
      },
      onError: (err) => {
        lastError = err;
      },
    });

    const newerAgent: AgentRecord = {
      id: "grpc-order-agent",
      name: "gRPC Order Agent",
      framework: "OpenTelemetry",
      environment: "production",
      capture: "receiving",
      lastCapture: null,
      slack: "C-new",
    };
    const staleAgent: AgentRecord = {
      ...newerAgent,
      capture: "setup-required",
      slack: null,
    };

    // Newer refresh finishes first.
    resolveFastRefresh([newerAgent]);
    expect(await fastPromise).toBe(true);
    expect(currentState).toEqual([newerAgent]);

    // Older refresh finishes late -> MUST NOT overwrite newer refresh!
    resolveSlowRefresh([staleAgent]);
    expect(await slowPromise).toBe(false);
    expect(currentState).toEqual([newerAgent]);
    expect(lastError).toBeNull();

    // Now start another in-flight refresh, then apply a local mutation (e.g. disconnect / Slack update).
    let resolveBeforeMutation!: (agents: AgentRecord[]) => void;
    const preMutationPromise = runGuardedAgentsLoad({
      workspaceId: wsA,
      seqRef,
      activeWorkspaceIdRef,
      agentsRef,
      agentsWorkspaceIdRef,
      loadFn: () =>
        new Promise<AgentRecord[]>((resolve) => {
          resolveBeforeMutation = resolve;
        }),
      onSuccess: (list) => {
        currentState = list;
      },
      onError: (err) => {
        lastError = err;
      },
    });

    // Local mutation bumps seqRef.current and updates state.
    const disconnectedAgent: AgentRecord = { ...newerAgent, capture: "disconnected" };
    seqRef.current += 1;
    currentState = [disconnectedAgent];
    agentsRef.current = currentState;

    resolveBeforeMutation([newerAgent]);
    expect(await preMutationPromise).toBe(false);
    expect(currentState).toEqual([disconnectedAgent]);

    // Finally, verify workspace switch drops in-flight loads from the previous workspace.
    let resolveCrossWs!: (agents: AgentRecord[]) => void;
    const crossWsPromise = runGuardedAgentsLoad({
      workspaceId: wsA,
      seqRef,
      activeWorkspaceIdRef,
      agentsRef,
      agentsWorkspaceIdRef,
      loadFn: () =>
        new Promise<AgentRecord[]>((resolve) => {
          resolveCrossWs = resolve;
        }),
      onSuccess: (list) => {
        currentState = list;
      },
      onError: (err) => {
        lastError = err;
      },
    });
    activeWorkspaceIdRef.current = wsB;
    resolveCrossWs([newerAgent]);
    expect(await crossWsPromise).toBe(false);
    expect(currentState).toEqual([disconnectedAgent]);
  });
});
