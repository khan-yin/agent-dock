import { Component, type ReactNode } from 'react';
import { useBi } from '../i18n';

interface BoundaryProps {
  title: string;
  detail: string;
  closeLabel: string;
  reloadLabel: string;
  onClose?: () => void;
  children: ReactNode;
}

interface BoundaryState {
  failed: boolean;
}

class PaperReaderErrorBoundaryInner extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { failed: false };

  static getDerivedStateFromError(): BoundaryState {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="grid h-full place-items-center px-6 text-center" role="alert">
        <div className="max-w-sm">
          <p className="text-[14px] font-medium text-zinc-800">{this.props.title}</p>
          <p className="mt-1.5 text-[12px] leading-5 text-zinc-500">{this.props.detail}</p>
          <div className="mt-4 flex items-center justify-center gap-2">
            {this.props.onClose && (
              <button type="button" onClick={this.props.onClose} className="ui-press rounded-lg border border-zinc-200 bg-white px-3 py-1.5 text-[12px] text-zinc-700 hover:bg-zinc-50">
                {this.props.closeLabel}
              </button>
            )}
            <button type="button" onClick={() => window.location.reload()} className="ui-press rounded-lg bg-zinc-900 px-3 py-1.5 text-[12px] text-white hover:bg-zinc-800">
              {this.props.reloadLabel}
            </button>
          </div>
        </div>
      </div>
    );
  }
}

/** 包住阅读器的懒加载。chunk 失败时只卸掉阅读器，主聊天仍可用。 */
export function PaperReaderErrorBoundary({ onClose, children }: { onClose?: () => void; children: ReactNode }) {
  const L = useBi();
  return (
    <PaperReaderErrorBoundaryInner
      onClose={onClose}
      title={L('阅读模式加载失败', 'Reading Mode failed to load')}
      detail={L('阅读器没有加载成功。可以关闭这一栏，或重新加载应用。对话仍然可用。', 'The reader did not load. Close this pane or reload the app. Chat stays available.')}
      closeLabel={L('关闭阅读器', 'Close reader')}
      reloadLabel={L('重新加载应用', 'Reload app')}
    >
      {children}
    </PaperReaderErrorBoundaryInner>
  );
}
