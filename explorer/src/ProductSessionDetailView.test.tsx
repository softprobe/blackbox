import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { SessionDetail, SpanDetail } from "./api";
import { E2eSpanDetails } from "./E2eTraceGraph";
import { ProductSessionDetailView } from "./ProductSessionDetailView";

describe("ProductSessionDetailView mobile badges and export surface removal", () => {
  const baseSession: SessionDetail = {
    session_id: "sess_detail_1",
    from: "2026-11-21T12:00:00.000Z",
    to: "2026-11-21T12:01:00.000Z",
    trace_count: 1,
    span_count: 1,
    spans: [],
    scores: [],
  };

  it("shows the session view tabs without Trace or Evidence", () => {
    const html = renderToStaticMarkup(
      <ProductSessionDetailView
        session={baseSession}
        spans={[]}
        findings={{}}
        onSelectFinding={vi.fn()}
        onFindingUpdated={vi.fn()}
        workspaceId="ws-123"
        onSelectStep={vi.fn()}
        onViewModeChange={vi.fn()}
        onBack={vi.fn()}
        onFindingPublished={vi.fn()}
      />,
    );
    expect(html).toMatch(/role="tab" aria-selected="true"[^>]*>Trajectory<\/button>/);
    expect(html).toMatch(/role="tab" aria-selected="false"[^>]*>Graph<\/button>/);
    expect(html).not.toMatch(/role="tab"[^>]*>\s*(Trace|Evidence)<\/button>/);
  });

  it("exposes labeling in the product session view when configured", () => {
    const html = renderToStaticMarkup(<ProductSessionDetailView
      session={baseSession} spans={[]} findings={{}} config={{ baseUrl: "", softprobeApiKey: "" }}
      onSelectFinding={vi.fn()} onFindingUpdated={vi.fn()} workspaceId="ws-123"
      onSelectStep={vi.fn()} onViewModeChange={vi.fn()} onBack={vi.fn()} onFindingPublished={vi.fn()}
    />);
    expect(html).toContain(">Labels<");
    expect(html).toContain("What happened?");
    expect(html).toContain("What should have happened?");
    expect(html).not.toContain("Label session</summary>");
    expect(html).toContain('aria-labelledby="session-view-labels"');
  });

  it("renders iOS/Android and Host Agent/OTel SDK badges for mobile ui_action sessions without any static Generate E2E test button", () => {
    const webUiSpan: SpanDetail = {
      trace_id: "11111111111111111111111111111111",
      span_id: "0000000000000010",
      session_id: "sess_web_1",
      name: "softprobe.ui.action",
      span_type: "ui_action",
      start_time: "2026-11-21T12:00:01.000Z",
      end_time: "2026-11-21T12:00:01.012Z",
      attributes: {
        "sp.observation.type": "ui_action",
        "sp.ui.action.schema": "sp-ui-action-1",
        "sp.ui.action.summary": "click Submit",
      },
      events: [],
    };

    const webHtml = renderToStaticMarkup(
      <ProductSessionDetailView
        session={{ ...baseSession, session_id: "sess_web_1", spans: [webUiSpan] }}
        spans={[webUiSpan]}
        findings={{}}
        onSelectFinding={vi.fn()}
        onFindingUpdated={vi.fn()}
        workspaceId="ws-123"
        onSelectStep={vi.fn()}
        onViewModeChange={vi.fn()}
        onBack={vi.fn()}
        onFindingPublished={vi.fn()}
      />,
    );
    expect(webHtml).toContain("Copy test prompt");
    expect(webHtml).not.toContain("Generate E2E test");
    expect(webHtml).not.toContain(">iOS<");
    expect(webHtml).not.toContain(">Android<");

    const mobileSpans: SpanDetail[] = [
      {
        trace_id: "22222222222222222222222222222222",
        span_id: "0000000000000020",
        session_id: "sess_mobile_1",
        name: "softprobe.ui.action",
        span_type: "ui_action",
        service_name: "com.acme.mobile.ios",
        start_time: "2026-11-21T12:00:01.000Z",
        end_time: "2026-11-21T12:00:01.012Z",
        attributes: {
          "sp.observation.type": "ui_action",
          "sp.platform": "ios",
          "sp.ui.action.source": "otel_sdk",
          "sp.ui.action.schema": "sp-ui-action-1",
          "sp.ui.action.summary": "tap Submit payment",
        },
        events: [],
      },
      {
        trace_id: "33333333333333333333333333333333",
        span_id: "0000000000000021",
        session_id: "sess_mobile_1",
        name: "softprobe.ui.action",
        span_type: "ui_action",
        service_name: "ai.softprobe.mobile.android",
        start_time: "2026-11-21T12:00:02.000Z",
        end_time: "2026-11-21T12:00:02.012Z",
        attributes: {
          "sp.observation.type": "ui_action",
          "sp.platform": "android",
          "sp.ui.action.capture_source": "host_agent",
          "sp.ui.action.schema": "sp-ui-action-1",
          "sp.ui.action.summary": "tap Redeem invite",
        },
        events: [],
      },
    ];

    const mobileHtml = renderToStaticMarkup(
      <ProductSessionDetailView
        session={{ ...baseSession, session_id: "sess_mobile_1", spans: mobileSpans }}
        spans={mobileSpans}
        findings={{}}
        onSelectFinding={vi.fn()}
        onFindingUpdated={vi.fn()}
        workspaceId="ws-123"
        onSelectStep={vi.fn()}
        onViewModeChange={vi.fn()}
        onBack={vi.fn()}
        onFindingPublished={vi.fn()}
      />,
    );
    expect(mobileHtml).toContain(">iOS<");
    expect(mobileHtml).toContain(">Android<");
    expect(mobileHtml).toContain(">OTel SDK<");
    expect(mobileHtml).toContain(">Host Agent<");
    expect(mobileHtml).not.toContain("Generate E2E test");
  });

  it("renders a lazy-loaded screenshot preview for safe ui_action screenshot URLs and omits unsafe ones", () => {
    const screenshotSpan: SpanDetail = {
      trace_id: "44444444444444444444444444444444",
      span_id: "0000000000000030",
      session_id: "sess_shot_1",
      name: "softprobe.ui.action",
      span_type: "ui_action",
      service_name: "com.acme.mobile.ios",
      start_time: "2026-11-21T12:00:01.000Z",
      end_time: "2026-11-21T12:00:01.012Z",
      attributes: {
        "sp.observation.type": "ui_action",
        "sp.platform": "ios",
        "sp.ui.action.summary": "tap Pay now",
        "sp.ui.action.screenshot": "https://cdn.example.com/shots/pay.png",
      },
      events: [],
    };

    const html = renderToStaticMarkup(
      <ProductSessionDetailView
        session={{ ...baseSession, session_id: "sess_shot_1", spans: [screenshotSpan] }}
        spans={[screenshotSpan]}
        findings={{}}
        onSelectFinding={vi.fn()}
        onFindingUpdated={vi.fn()}
        workspaceId="ws-123"
        viewMode="trace"
        selectedStepId="0000000000000030"
        onSelectStep={vi.fn()}
        onViewModeChange={vi.fn()}
        onBack={vi.fn()}
        onFindingPublished={vi.fn()}
      />,
    );
    expect(html).toContain('src="https://cdn.example.com/shots/pay.png"');
    expect(html).toContain('loading="lazy"');
    expect(html).toContain('alt="Screenshot for ');
    expect(html).toContain('class="ui-action-screenshot"');

    const e2eHtml = renderToStaticMarkup(
      <E2eSpanDetails
        span={screenshotSpan}
        children={[]}
        sessionSpans={[screenshotSpan]}
        details={new Map([[screenshotSpan.span_id, screenshotSpan]])}
        onSelect={vi.fn()}
      />,
    );
    expect(e2eHtml).toContain('src="https://cdn.example.com/shots/pay.png"');
    expect(e2eHtml).toContain('loading="lazy"');
    expect(e2eHtml).toContain('alt="Screenshot for ');

    const unsafeSpan: SpanDetail = {
      ...screenshotSpan,
      span_id: "0000000000000031",
      attributes: {
        "sp.observation.type": "ui_action",
        "sp.platform": "ios",
        "sp.ui.action.summary": "tap Pay now",
        "sp.ui.action.screenshot": "javascript:alert(1)",
      },
    };
    const unsafeHtml = renderToStaticMarkup(
      <ProductSessionDetailView
        session={{ ...baseSession, session_id: "sess_shot_unsafe", spans: [unsafeSpan] }}
        spans={[unsafeSpan]}
        findings={{}}
        onSelectFinding={vi.fn()}
        onFindingUpdated={vi.fn()}
        workspaceId="ws-123"
        viewMode="trace"
        selectedStepId="0000000000000031"
        onSelectStep={vi.fn()}
        onViewModeChange={vi.fn()}
        onBack={vi.fn()}
        onFindingPublished={vi.fn()}
      />,
    );
    expect(unsafeHtml).not.toContain("<img");
    expect(unsafeHtml).not.toContain('src="javascript:');
    expect(unsafeHtml).not.toContain('class="ui-action-screenshot"');
  });
});
