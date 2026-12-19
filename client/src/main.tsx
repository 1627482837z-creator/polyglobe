import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import "./liquid-glass-shim.css";
import "./theme.css";
import "./desktop.css";
import "./arrival.css";
import "./motion.css"; // 动效系统：令牌、关键帧与动效类（theme.css 之后引入）

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 2,
      refetchOnWindowFocus: false,
      staleTime: 60_000,
    },
  },
});

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      {/* R-11：顶层错误边界，渲染异常时兜底不白屏 */}
      <ErrorBoundary label="页面">
        <App />
      </ErrorBoundary>
    </QueryClientProvider>
  </React.StrictMode>,
);
