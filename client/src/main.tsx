import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import ErrorBoundary from "./ErrorBoundary";
import "./liquid-glass-shim.css";
import "./theme.css";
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
      <ErrorBoundary
        title="页面加载失败"
        message="页面某部分出错了，新闻列表可能仍可查看。刷新页面可以重试。"
      >
        <App />
      </ErrorBoundary>
    </QueryClientProvider>
  </React.StrictMode>,
);
