import React from "react";
import { createRoot } from "react-dom/client";
import "./styles/tokens.css";
import "./styles/app.css";
import { App } from "./App";

try {
  const saved = localStorage.getItem("raydeck-theme");
  const mode =
    saved === "dark" || saved === "light" || saved === "system"
      ? saved
      : "system";
  const resolved =
    mode === "system"
      ? window.matchMedia &&
        window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light"
      : mode;
  document.documentElement.setAttribute("data-theme", resolved);
} catch {
  // ignore storage failure
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
