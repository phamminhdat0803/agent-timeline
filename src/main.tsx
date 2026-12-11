import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { isLiveWindow } from "./api";
import "./shadcn.css";
import "./styles.css";

// Trong Tauri: chặn menu chuột phải của WebView, trừ ô nhập và vùng cho phép chọn chữ.
if ("__TAURI_INTERNALS__" in window) {
  window.addEventListener("contextmenu", (e) => {
    if (!(e.target as HTMLElement).closest("input, textarea, .seltext")) e.preventDefault();
  });
}

// Cửa sổ "Màn hình Live" dùng chung trang này, chỉ khác nhãn cửa sổ (Tauri) hoặc `#live` (trình duyệt).
const live = await isLiveWindow();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App live={live} />
  </StrictMode>,
);
