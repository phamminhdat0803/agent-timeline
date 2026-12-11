import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./shadcn.css";
import "./styles.css";

// Trong Tauri: chặn menu chuột phải của WebView, trừ ô nhập và vùng cho phép chọn chữ.
if ("__TAURI_INTERNALS__" in window) {
  window.addEventListener("contextmenu", (e) => {
    if (!(e.target as HTMLElement).closest("input, textarea, .seltext")) e.preventDefault();
  });
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
