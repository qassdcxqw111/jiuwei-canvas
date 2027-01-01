import { spaceQueryClient } from "@hatch/space-sdk/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { Component, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./theme.css";

/* Boot error boundary (2026-11-24): a render crash anywhere under App
   used to leave the user on a dead black screen with no explanation
   and no way out. Catch it and offer a plain recovery panel with a
   reload button instead. Inline styles only, so the panel reads fine
   even if theme.css failed to load. */
class BootErrorBoundary extends Component<
  { children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: unknown): void {
    console.error("app render failed", error);
  }

  override render(): ReactNode {
    if (this.state.failed) {
      return (
        <div
          style={{
            position: "fixed",
            inset: 0,
            background: "#171d28",
            color: "#eae7da",
            fontFamily: "system-ui, sans-serif",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            flexDirection: "column",
            gap: 16,
            padding: 24,
            textAlign: "center",
          }}
        >
          <p style={{ fontSize: 16, lineHeight: 1.6, margin: 0 }}>
            页面打开时出了点问题，没能正常显示。
            <br />
            点下面按钮重新加载一次；数据都存在服务端，不会丢。
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              minHeight: 44,
              padding: "0 24px",
              borderRadius: 8,
              border: "1px solid #46536a",
              background: "#5ea9b8",
              color: "#10222a",
              fontSize: 16,
              fontWeight: 600,
            }}
          >
            重新加载
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

/* 全局错误只记录不弹窗（闪退修复）：避免未捕获异常把页面打死
   或反复弹错；渲染崩溃由 BootErrorBoundary / 视图兜底接住。 */
window.addEventListener("error", (e) => {
  console.error("window error", e.message);
});
window.addEventListener("unhandledrejection", (e) => {
  console.error("unhandled rejection", e.reason);
  e.preventDefault();
});

const rootEl = document.querySelector<HTMLElement>("[data-generated-space-root]");
if (!rootEl) {
  throw new Error("missing generated space root element");
}

// If you edit this file: keep `<QueryClientProvider client={spaceQueryClient}>`
// wrapping the app (every space shares the SDK's QueryClient), and keep
// BOTH the `hatch-space-root` class AND the `data-hatch-space-root`
// attribute on the outer div. The SDK styles select on
// `.hatch-space-root[data-hatch-space-root]` to apply mobile safe-area
// insets (notches, gesture bars, etc.), correct viewport sizing, and the
// hosting header/chrome offsets — dropping either breaks layout silently.
createRoot(rootEl).render(
  <StrictMode>
    <QueryClientProvider client={spaceQueryClient}>
      <div className="hatch-space-root" data-hatch-space-root>
        <BootErrorBoundary>
          <App />
        </BootErrorBoundary>
      </div>
    </QueryClientProvider>
  </StrictMode>,
);

/* The app bundle has arrived and is mounting: take the inline boot
   overlay (client/index.html) down right away. The overlay's own
   MutationObserver does the same when the root gains children; doing
   it here too covers webviews where that observer never fires. The
   first version of that overlay was never removed by anyone, so on
   slow networks it stayed on top of the fully loaded app forever. */
document.getElementById("jj-boot-loading")?.remove();
