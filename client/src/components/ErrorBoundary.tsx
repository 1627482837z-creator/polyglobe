import { Component, type ReactNode } from "react";

/**
 * 错误边界（R-11，2026-12-10）。
 * Three.js 初始化失败（无 WebGL2 等）、渲染异常时不再整页白屏，
 * 而是显示可操作的兜底：说明原因 + 刷新按钮。子组件卸载时 React 会
 * 正常走 Globe 的 cleanup（取消 RAF、dispose renderer，见 Globe.tsx）。
 */
type Props = {
  children: ReactNode;
  /** 出错区域名，用于兜底文案 */
  label?: string;
  fallback?: ReactNode;
};

type State = { error: Error | null };

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error): void {
    console.error(`[ErrorBoundary:${this.props.label ?? "app"}]`, error);
  }

  private retry = (): void => {
    this.setState({ error: null });
  };

  render(): ReactNode {
    if (!this.state.error) return this.props.children;
    if (this.props.fallback) return this.props.fallback;
    const label = this.props.label ?? "页面";
    return (
      <div
        role="alert"
        style={{
          padding: 24,
          margin: 16,
          border: "1px solid var(--glass-border, #ccc)",
          borderRadius: 12,
          background: "var(--solid-1, #fff)",
          color: "var(--text, #111)",
          lineHeight: 1.6,
        }}
      >
        <h2 style={{ margin: "0 0 8px", fontSize: 17 }}>{label}出错了，未白屏</h2>
        <p style={{ margin: "0 0 8px", fontSize: 14 }}>
          {this.state.error.message || "渲染失败"}
        </p>
        <p style={{ margin: "0 0 12px", fontSize: 13, opacity: 0.8 }}>
          常见原因：浏览器不支持 WebGL（地球渲染需要）、显卡驱动异常。
          其余功能（频道列表、头条流）不受影响时可继续用；点下面按钮重试，
          或刷新整个页面。
        </p>
        <button
          type="button"
          className="btn small"
          onClick={this.retry}
          style={{ marginRight: 8 }}
        >
          重试
        </button>
        <button
          type="button"
          className="btn small"
          onClick={() => window.location.reload()}
        >
          刷新页面
        </button>
      </div>
    );
  }
}
