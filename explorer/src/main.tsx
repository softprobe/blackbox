import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { initAnalytics } from "./analytics";
import { App } from "./App";
import { LangProvider } from "./i18n";
import "./design-system.css";
import "./styles.css";
import "./product.css";
import "./review.css";
import "./twright.css";

initAnalytics();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <LangProvider>
      <App />
    </LangProvider>
  </StrictMode>,
);
