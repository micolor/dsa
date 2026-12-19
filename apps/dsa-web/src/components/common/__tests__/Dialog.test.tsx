import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import { Dialog } from '../Dialog';

function DialogHarness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>打开详情</button>
      <Dialog isOpen={open} onClose={() => setOpen(false)} title="持仓详情" ariaLabel="持仓详情">
        <p>正文</p>
      </Dialog>
    </>
  );
}

describe('Dialog', () => {
  it('restores focus to the trigger after closing', () => {
    render(<DialogHarness />);
    const trigger = screen.getByRole('button', { name: '打开详情' });
    trigger.focus();
    fireEvent.click(trigger);

    expect(screen.getByRole('dialog', { name: '持仓详情' })).toBeInTheDocument();
    // 模拟点遮罩或关闭按钮后焦点落到 body 的情况。
    trigger.blur();
    expect(document.activeElement).toBe(document.body);

    fireEvent.click(screen.getByRole('button', { name: '关闭' }));

    expect(screen.queryByRole('dialog', { name: '持仓详情' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('does not restore focus mid-open when onClose identity changes', () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();

    const { rerender } = render(
      <Dialog isOpen onClose={() => {}} title="持仓详情" ariaLabel="持仓详情">正文</Dialog>,
    );
    const closeButton = screen.getByRole('button', { name: '关闭' });
    closeButton.focus();

    rerender(
      <Dialog isOpen onClose={() => {}} title="持仓详情" ariaLabel="持仓详情">正文</Dialog>,
    );
    expect(closeButton).toHaveFocus();

    rerender(
      <Dialog isOpen={false} onClose={() => {}} title="持仓详情" ariaLabel="持仓详情">正文</Dialog>,
    );
    expect(trigger).toHaveFocus();
    trigger.remove();
  });

  it('lets only the topmost dialog trap Tab when dialogs are stacked', () => {
    render(
      <>
        <Dialog isOpen onClose={() => {}} title="底层弹窗" ariaLabel="底层弹窗">
          <button type="button">底层一</button>
          <button type="button">底层二</button>
        </Dialog>
        <Dialog isOpen onClose={() => {}} title="顶层弹窗" ariaLabel="顶层弹窗">
          <button type="button">顶层一</button>
          <button type="button">顶层二</button>
          <button type="button">顶层三</button>
        </Dialog>
      </>,
    );

    const middle = screen.getByRole('button', { name: '顶层二' });
    middle.focus();

    // 中间控件不在边界上，顶层陷阱不应拦截；底层陷阱也不能抢走焦点。
    const notCancelled = fireEvent.keyDown(document, { key: 'Tab' });
    expect(notCancelled).toBe(true);
    expect(middle).toHaveFocus();
  });
});
