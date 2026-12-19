import type React from 'react';
import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useEscTopLayer } from '../../hooks/useEscTopLayer';

interface DialogProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  ariaLabel: string;
  eyebrow?: string;
  widthClassName?: string;
  maxHeightClassName?: string;
  children: React.ReactNode;
}

/**
 * Centered modal dialog with macOS-material styling.
 * Closes on Escape, backdrop click, or the close button; locks body scroll while open.
 */
export const Dialog: React.FC<DialogProps> = ({
  isOpen,
  onClose,
  title,
  ariaLabel,
  eyebrow,
  widthClassName = 'sm:max-w-2xl',
  maxHeightClassName = 'max-h-[88vh]',
  children,
}) => {
  const { modalRef, isCovered } = useEscTopLayer();
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  // 关闭后把焦点还给打开弹窗的元素：点遮罩或关闭按钮时焦点会落到 body，
  // 弹窗卸载后如果不归还，键盘/读屏用户就丢失了位置。单独按 isOpen 建 effect，
  // 避免 onClose 每次渲染换引用时误触发归还。
  useEffect(() => {
    if (!isOpen) return;
    const active = document.activeElement;
    restoreFocusRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
    return () => {
      const target = restoreFocusRef.current;
      restoreFocusRef.current = null;
      if (target?.isConnected) {
        target.focus();
      }
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      // 上面还压着别的模态（例如从对话框里发起的确认框）时让位，见 `useEscTopLayer`。
      if (e.key === 'Escape' && !isCovered()) {
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [isOpen, onClose, isCovered]);

  if (!isOpen) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[140] flex items-end bg-background/25 backdrop-blur-sm sm:items-center sm:justify-center"
      onClick={onClose}
    >
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        onClick={(e) => e.stopPropagation()}
        className={`relative flex w-full flex-col overflow-hidden rounded-t-2xl glass-surface-strong shadow-soft-card-strong sm:rounded-2xl ${widthClassName} ${maxHeightClassName}`}
      >
        <div className="flex flex-shrink-0 items-start justify-between gap-4 border-b border-border/60 px-5 py-4">
          <div className="min-w-0">
            {eyebrow ? (
              <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-muted-text">{eyebrow}</p>
            ) : null}
            <h2 className="mt-1 text-lg font-semibold text-foreground">{title}</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-border/70 bg-card/80 text-secondary-text transition-colors hover:bg-hover hover:text-foreground"
            aria-label="关闭"
          >
            <X aria-hidden="true" className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">{children}</div>
      </div>
    </div>,
    document.body,
  );
};
