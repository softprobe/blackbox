import { currentBlackboxMcpEnvironment } from "./blackboxAgentSetup";
import { McpSetupCard } from "./McpSetupCard";

export function BlackboxMcpView() {
  const environment = currentBlackboxMcpEnvironment();

  return (
    <div className="page blackbox-mcp-page">
      <div className="page-head">
        <div>
          <h1>Blackbox MCP</h1>
          <div className="page-sub">
            Connect a coding agent to this {environment} Explorer workspace. Instructions use the current environment automatically.
          </div>
        </div>
      </div>
      <McpSetupCard idPrefix="blackboxMcpPage" />
    </div>
  );
}
