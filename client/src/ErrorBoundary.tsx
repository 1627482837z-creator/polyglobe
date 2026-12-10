import { Component, type ReactNode } from "react";

type Props = {
  children: ReactNode;
  /** 失败时显示的标题，默认通用提示 */
  title?: string;
  /** 失败时显示的说明 */
  message?: string;
};

type State = { hasError: boolean; error: Error | null };

/**
 * 错误边界：WebGL 初始化失败、Three.js 抛错等不应整站白屏。
 * 捕获后只替换出问题的那块区域（地球或整个 App），其余列表仍可看。
 */
export default class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, error: null };

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: { componentStack: string }) {
    console.error("[ErrorBoundary]", error, info.componentStack);
  }

  render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <div className="error-fallback" role="alert">
        <strong>{this.props.title ?? "这部分内容加载失败"}</strong>
        <p>{this.props.message ?? "已为你保留新闻列表和头条，刷新页面可以重试。"}</p>
        {this.state.error && (
          <p className="error-fallback-detail">{this.state.error.message}</p>
        )}
        <button
          className="btn small"
          onClick={() => this.setState({ hasError: false, error: null })}
        >
          重试
        </button>
      </div>
    );
  }
}
