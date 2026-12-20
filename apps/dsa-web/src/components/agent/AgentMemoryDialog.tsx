import type React from 'react';
import { useCallback, useEffect, useState } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { agentApi } from '../../api/agent';
import type { AgentMemory } from '../../api/agent';
import { getParsedApiError } from '../../api/error';
import { Button, Dialog } from '../common';
import { useUiLanguage } from '../../contexts/UiLanguageContext';

interface AgentMemoryDialogProps {
  isOpen: boolean;
  onClose: () => void;
}

type MemoryCategory = AgentMemory['category'];

const CATEGORIES: MemoryCategory[] = ['preference', 'context'];

const AgentMemoryDialog: React.FC<AgentMemoryDialogProps> = ({ isOpen, onClose }) => {
  const { t } = useUiLanguage();
  const [memories, setMemories] = useState<AgentMemory[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [newCategory, setNewCategory] = useState<MemoryCategory>('preference');
  const [newContent, setNewContent] = useState('');
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editCategory, setEditCategory] = useState<MemoryCategory>('preference');
  const [editContent, setEditContent] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setMemories(await agentApi.getMemories());
    } catch (loadError) {
      setError(getParsedApiError(loadError).message || t('chat.memoryLoadError'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (!isOpen) return;
    setNewContent('');
    setEditingId(null);
    setConfirmClear(false);
    void load();
  }, [isOpen, load]);

  const categoryLabel = (category: MemoryCategory): string => (
    category === 'context' ? t('chat.memoryCategoryContext') : t('chat.memoryCategoryPreference')
  );

  const handleCreate = async () => {
    const content = newContent.trim();
    if (!content) return;
    setSaving(true);
    setError('');
    try {
      const memory = await agentApi.createMemory({ category: newCategory, content });
      setMemories((current) => [memory, ...current]);
      setNewContent('');
    } catch (saveError) {
      setError(getParsedApiError(saveError).message || t('chat.memorySaveError'));
    } finally {
      setSaving(false);
    }
  };

  const startEdit = (memory: AgentMemory) => {
    setEditingId(memory.id);
    setEditCategory(memory.category);
    setEditContent(memory.content);
    setError('');
  };

  const handleSaveEdit = async (memoryId: number) => {
    const content = editContent.trim();
    if (!content) return;
    setSaving(true);
    setError('');
    try {
      const updated = await agentApi.updateMemory(memoryId, { category: editCategory, content });
      setMemories((current) => current.map((item) => (item.id === memoryId ? updated : item)));
      setEditingId(null);
    } catch (saveError) {
      setError(getParsedApiError(saveError).message || t('chat.memorySaveError'));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (memoryId: number) => {
    setSaving(true);
    setError('');
    try {
      await agentApi.deleteMemory(memoryId);
      setMemories((current) => current.filter((item) => item.id !== memoryId));
    } catch (deleteError) {
      setError(getParsedApiError(deleteError).message || t('chat.memorySaveError'));
    } finally {
      setSaving(false);
    }
  };

  const handleClear = async () => {
    setSaving(true);
    setError('');
    try {
      await agentApi.clearMemories();
      setMemories([]);
      setConfirmClear(false);
    } catch (clearError) {
      setError(getParsedApiError(clearError).message || t('chat.memorySaveError'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      isOpen={isOpen}
      onClose={onClose}
      title={t('chat.memoryTitle')}
      ariaLabel={t('chat.memoryTitle')}
      widthClassName="sm:max-w-2xl"
    >
      <div className="space-y-4" data-testid="agent-memory-dialog">
        <p className="text-xs leading-relaxed text-secondary-text">{t('chat.memoryDescription')}</p>
        {error ? (
          <p className="rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger" role="alert">
            {error}
          </p>
        ) : null}

        <div className="space-y-2 rounded-xl border border-border/60 bg-card/60 p-3">
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('chat.memoryTitle')}>
            {CATEGORIES.map((category) => (
              <button
                key={category}
                type="button"
                aria-pressed={newCategory === category}
                onClick={() => setNewCategory(category)}
                className={`rounded-full border px-2.5 py-1 text-xs transition-colors ${newCategory === category ? 'border-primary/40 bg-primary/15 text-primary' : 'border-border/60 text-secondary-text hover:bg-hover'}`}
              >
                {categoryLabel(category)}
              </button>
            ))}
          </div>
          <textarea
            value={newContent}
            onChange={(event) => setNewContent(event.target.value.slice(0, 500))}
            placeholder={t('chat.memoryPlaceholder')}
            rows={2}
            aria-label={t('chat.memoryPlaceholder')}
            className="w-full rounded-lg border border-border/60 bg-background/50 px-3 py-2 text-sm text-foreground"
          />
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-muted-text">{newContent.length}/500</span>
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={saving || !newContent.trim()}
              onClick={() => void handleCreate()}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              {t('chat.memoryAdd')}
            </Button>
          </div>
        </div>

        {loading ? (
          <p className="py-4 text-center text-xs text-secondary-text">{t('common.loading')}</p>
        ) : memories.length === 0 ? (
          <p className="py-4 text-center text-xs text-muted-text">{t('chat.memoryEmpty')}</p>
        ) : (
          <ul className="space-y-2">
            {memories.map((memory) => (
              <li
                key={memory.id}
                className="rounded-xl border border-border/50 bg-card/40 p-3"
                data-testid={`agent-memory-${memory.id}`}
              >
                {editingId === memory.id ? (
                  <div className="space-y-2">
                    <div className="flex flex-wrap gap-1.5">
                      {CATEGORIES.map((category) => (
                        <button
                          key={category}
                          type="button"
                          aria-pressed={editCategory === category}
                          onClick={() => setEditCategory(category)}
                          className={`rounded-full border px-2.5 py-1 text-xs transition-colors ${editCategory === category ? 'border-primary/40 bg-primary/15 text-primary' : 'border-border/60 text-secondary-text hover:bg-hover'}`}
                        >
                          {categoryLabel(category)}
                        </button>
                      ))}
                    </div>
                    <textarea
                      value={editContent}
                      onChange={(event) => setEditContent(event.target.value.slice(0, 500))}
                      rows={2}
                      aria-label={t('chat.memoryTitle')}
                      className="w-full rounded-lg border border-border/60 bg-background/50 px-3 py-2 text-sm text-foreground"
                    />
                    <div className="flex justify-end gap-2">
                      <Button type="button" variant="secondary" size="sm" onClick={() => setEditingId(null)}>
                        {t('chat.memoryCancel')}
                      </Button>
                      <Button
                        type="button"
                        variant="primary"
                        size="sm"
                        disabled={saving || !editContent.trim()}
                        onClick={() => void handleSaveEdit(memory.id)}
                      >
                        {t('chat.memorySave')}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <span className="rounded-full border border-border/60 px-1.5 py-0.5 text-[10px] text-secondary-text">
                        {categoryLabel(memory.category)}
                      </span>
                      <p className="mt-1.5 whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">
                        {memory.content}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={t('chat.memorySave')}
                        onClick={() => startEdit(memory)}
                      >
                        <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-label={t('chat.memoryDelete')}
                        disabled={saving}
                        onClick={() => void handleDelete(memory.id)}
                      >
                        <Trash2 className="h-3.5 w-3.5 text-danger" aria-hidden="true" />
                      </Button>
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}

        {memories.length > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-3">
            <span className="text-[11px] text-muted-text">{t('chat.memoryThinkingHint')}</span>
            {confirmClear ? (
              <div className="flex items-center gap-2">
                <span className="text-xs text-secondary-text">{t('chat.memoryClearConfirm')}</span>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => setConfirmClear(false)}
                >
                  {t('chat.memoryCancel')}
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={saving}
                  onClick={() => void handleClear()}
                >
                  {t('chat.memoryClearAll')}
                </Button>
              </div>
            ) : (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={saving}
                onClick={() => setConfirmClear(true)}
              >
                {t('chat.memoryClearAll')}
              </Button>
            )}
          </div>
        ) : null}
      </div>
    </Dialog>
  );
};

export default AgentMemoryDialog;
