import { ConfirmDialog } from '../common';
import type { PortfolioText } from '../../locales/featureText';
import { formatUiText } from '../../i18n/uiText';


export type PendingDeleteItem = { eventType: 'trade' | 'cash' | 'corporate'; id: number; message: string };
export type PendingAccountDeleteItem = { accountId: number; accountName: string };

export type PortfolioDeleteDialogsProps = {
  text: PortfolioText;
  pendingDelete: PendingDeleteItem | null;
  deleteLoading: boolean;
  onConfirmDelete: () => Promise<void>;
  onCancelDelete: () => void;
  pendingAccountDelete: PendingAccountDeleteItem | null;
  accountDeleteLoading: boolean;
  onConfirmAccountDelete: () => Promise<void>;
  onCancelAccountDelete: () => void;
};

export function PortfolioDeleteDialogs({ text, pendingDelete, deleteLoading, onConfirmDelete, onCancelDelete, pendingAccountDelete, accountDeleteLoading, onConfirmAccountDelete, onCancelAccountDelete }: PortfolioDeleteDialogsProps) {
  return (
    <>
      <ConfirmDialog
        isOpen={Boolean(pendingDelete)}
        title={text.deleteEventTitle}
        message={pendingDelete?.message || text.deleteEventFallback}
        confirmText={deleteLoading ? text.deleting : text.confirmDelete}
        cancelText={text.cancel}
        isDanger
        onConfirm={() => void onConfirmDelete()}
        onCancel={() => {
          if (!deleteLoading) {
            onCancelDelete();
          }
        }}
      />
      <ConfirmDialog
        isOpen={Boolean(pendingAccountDelete)}
        title={text.deleteAccountTitle}
        message={
          pendingAccountDelete
            ? formatUiText(text.deleteAccountMessage, {
              name: pendingAccountDelete.accountName,
              id: pendingAccountDelete.accountId,
            })
            : ''
        }
        confirmText={accountDeleteLoading ? text.deletingAccount : text.deleteAccountConfirm}
        isDanger
        onConfirm={() => void onConfirmAccountDelete()}
        onCancel={() => {
          if (!accountDeleteLoading) {
            onCancelAccountDelete();
          }
        }}
      />
    </>
  );
}
