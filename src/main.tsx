import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App";
import { boot } from "./app/boot";
import { ErrorBoundary } from "./app/components/ErrorBoundary";
import { toast } from "./app/store";
import "./app/styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("index.html is missing the #root element.");

// A stray error is logged in full and told once, in plain words, not left to the console.
let toldAt = 0;
const tell = (detail: unknown): void => {
  console.error("unhandled:", detail);
  if (Date.now() - toldAt < 10000) return;
  toldAt = Date.now();
  toast("Something went wrong in the page. Your part is saved; carry on.", "bad");
};
window.addEventListener("error", (e) => tell(e.error ?? e.message));
window.addEventListener("unhandledrejection", (e) => tell(e.reason));

boot();
createRoot(root).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
