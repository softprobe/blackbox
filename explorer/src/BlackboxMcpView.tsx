import { currentBlackboxMcpEnvironment } from "./blackboxAgentSetup";
import { useT } from "./i18n";
import { McpSetupCard } from "./McpSetupCard";

export function BlackboxMcpView() {
  const t = useT();
  const environment = currentBlackboxMcpEnvironment();

  return (
    <div className="page blackbox-mcp-page">
      <div className="page-head">
        <div>
          <h1>{t("nav.blackboxMcp")}</h1>
          <div className="page-sub">
            {t("mcp.pageSub", { env: environment })}
          </div>
        </div>
      </div>
      <McpSetupCard idPrefix="blackboxMcpPage" />
    </div>
  );
}
