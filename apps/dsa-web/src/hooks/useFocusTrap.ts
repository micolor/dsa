import { useEffect, type RefObject } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'iframe',
  'object',
  'embed',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

const isHiddenElement = (element: HTMLElement): boolean => {
  if (element.hidden) return true;
  if (element.closest('[hidden], [aria-hidden="true"]')) return true;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    // 向上检查祖先：例如移动端侧栏在 lg 断点被父级 `lg:hidden` 隐藏后，
    // 内部元素的自身 computed style 仍是可见的，但整块抽屉已不在页面上。
    let current: HTMLElement | null = element;
    while (current) {
      const style = window.getComputedStyle(current);
      if (style.display === 'none' || style.visibility === 'hidden') return true;
      current = current.parentElement;
    }
  }
  return false;
};

// 同一时刻只允许最上层（最后激活）的焦点陷阱处理 Tab；避免站内助手或移动端
// 侧栏打开 Dialog 时，下层陷阱把焦点抢走，导致 Tab 无法在弹窗内逐项移动。
const activeTrapStack: HTMLElement[] = [];

function removeTrapFromStack(container: HTMLElement): void {
  const index = activeTrapStack.lastIndexOf(container);
  if (index >= 0) {
    activeTrapStack.splice(index, 1);
  }
}

export const getFocusableElements = (container: HTMLElement): HTMLElement[] =>
  Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
    .filter((element) => !element.hasAttribute('disabled') && element.tabIndex !== -1 && !isHiddenElement(element));

export interface UseFocusTrapOptions {
  /**
   * 激活时把焦点放到哪里：
   * - `first`：第一个可聚焦元素（默认）
   * - `container`：容器自身（需要焦点落在对话框本身时）
   * - `none`：不主动移动焦点，只接管 Tab / Shift+Tab 循环与关闭后的焦点归还
   */
  initialFocus?: 'first' | 'container' | 'none';
  /** 关闭后归还焦点的目标；不传时归还给激活前聚焦的元素。 */
  restoreFocusRef?: RefObject<HTMLElement | null>;
}

/**
 * 在 `active` 为 true 期间把键盘焦点限制在 `containerRef` 内部：
 * Tab / Shift+Tab 在首尾可聚焦元素之间循环，关闭（或组件卸载）后把焦点
 * 归还给打开前的元素或显式指定的触发器，避免键盘/读屏用户丢失位置。
 */
export function useFocusTrap<T extends HTMLElement>(
  containerRef: RefObject<T | null>,
  active: boolean,
  options: UseFocusTrapOptions = {},
): void {
  const { initialFocus = 'first', restoreFocusRef } = options;

  useEffect(() => {
    if (!active) return undefined;
    const container = containerRef.current;
    if (!container) return undefined;

    const previousActive =
      document.activeElement instanceof HTMLElement && document.activeElement !== document.body
        ? document.activeElement
        : null;
    const explicitRestoreTarget = restoreFocusRef?.current ?? null;

    const focusFirstOrContainer = () => {
      const focusables = getFocusableElements(container);
      if (initialFocus === 'first' && focusables.length > 0) {
        focusables[0].focus();
        return;
      }
      if (!container.hasAttribute('tabindex')) {
        container.setAttribute('tabindex', '-1');
      }
      container.focus({ preventScroll: true });
    };

    activeTrapStack.push(container);

    if (initialFocus !== 'none') {
      focusFirstOrContainer();
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      if (activeTrapStack[activeTrapStack.length - 1] !== container) return;
      if (isHiddenElement(container)) return;
      const focusables = getFocusableElements(container);
      if (focusables.length === 0) {
        event.preventDefault();
        focusFirstOrContainer();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const activeElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (!activeElement || activeElement === container || !container.contains(activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && activeElement === first) {
        event.preventDefault();
        last.focus();
        return;
      }
      if (!event.shiftKey && activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
      removeTrapFromStack(container);
      const explicitTarget = explicitRestoreTarget;
      const target = explicitTarget ?? previousActive;
      if (target?.isConnected) {
        target.focus();
      }
    };
  }, [active, containerRef, initialFocus, restoreFocusRef]);
}
