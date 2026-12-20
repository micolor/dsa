# -*- coding: utf-8 -*-
"""User-maintained long-term memory for Ask-stock (preferences and context)."""

from __future__ import annotations

from typing import Any, Dict, List, Optional

from src.storage import DatabaseManager

MEMORY_CATEGORIES = ("preference", "context")
MEMORY_CATEGORY_LABELS = {
    "preference": "偏好",
    "context": "常用背景",
}
MAX_MEMORY_CONTENT_CHARS = 500
MAX_MEMORY_ITEMS = 50
MAX_PROMPT_SECTION_CHARS = 3000


class AgentMemoryValidationError(ValueError):
    """Raised when a user memory request is invalid."""


def normalize_memory_category(value: Any) -> str:
    category = str(value or "preference").strip().lower()
    if category not in MEMORY_CATEGORIES:
        raise AgentMemoryValidationError("category 只支持 preference / context")
    return category


def normalize_memory_content(value: Any) -> str:
    content = str(value or "").strip()
    if not content:
        raise AgentMemoryValidationError("记忆内容不能为空")
    if len(content) > MAX_MEMORY_CONTENT_CHARS:
        raise AgentMemoryValidationError(
            f"记忆内容不能超过 {MAX_MEMORY_CONTENT_CHARS} 个字符"
        )
    return content


class AgentMemoryService:
    """Validate and persist Ask-stock user memories."""

    def __init__(self, db: Optional[DatabaseManager] = None) -> None:
        self.db = db or DatabaseManager.get_instance()

    def list_memories(self) -> List[Dict[str, Any]]:
        return self.db.list_agent_memories(limit=MAX_MEMORY_ITEMS)

    def create_memory(self, *, category: Any, content: Any) -> Dict[str, Any]:
        normalized_category = normalize_memory_category(category)
        normalized_content = normalize_memory_content(content)
        if self.db.count_agent_memories() >= MAX_MEMORY_ITEMS:
            raise AgentMemoryValidationError(
                f"最多保存 {MAX_MEMORY_ITEMS} 条长期记忆，请先删除或清理旧记忆"
            )
        return self.db.create_agent_memory(
            category=normalized_category,
            content=normalized_content,
        )

    def update_memory(
        self,
        memory_id: int,
        *,
        category: Any = None,
        content: Any = None,
    ) -> Dict[str, Any]:
        fields: Dict[str, Any] = {}
        if category is not None:
            fields["category"] = normalize_memory_category(category)
        if content is not None:
            fields["content"] = normalize_memory_content(content)
        if not fields:
            raise AgentMemoryValidationError("没有需要更新的字段")
        existing = next(
            (item for item in self.db.list_agent_memories(limit=200) if int(item["id"]) == int(memory_id)),
            None,
        )
        if existing is None:
            raise KeyError(memory_id)
        updated = self.db.update_agent_memory(int(memory_id), **fields)
        if updated is None:
            raise KeyError(memory_id)
        return updated

    def delete_memory(self, memory_id: int) -> bool:
        return self.db.delete_agent_memory(int(memory_id))

    def clear_memories(self, category: Optional[str] = None) -> int:
        normalized_category = normalize_memory_category(category) if category is not None else None
        return self.db.clear_agent_memories(category=normalized_category)


def build_memory_prompt_section(db: Optional[DatabaseManager] = None) -> str:
    """Render user memories as a system prompt section; fail open on DB errors."""
    try:
        manager = db or DatabaseManager.get_existing_instance()
        if manager is None:
            return ""
        memories = manager.list_agent_memories(limit=MAX_MEMORY_ITEMS)
    except Exception:
        return ""
    if not memories:
        return ""

    lines = [
        "## 用户长期记忆",
        "",
        "以下内容由用户维护，代表其偏好和常用背景。请在不违背用户当前明确指令、事实与数据的前提下参考：",
    ]
    seen = set()
    total_chars = sum(len(line) for line in lines)
    for item in memories:
        content = str(item.get("content") or "").strip()
        if not content:
            continue
        category = str(item.get("category") or "preference")
        label = MEMORY_CATEGORY_LABELS.get(category, category)
        line = f"- [{label}] {content}"
        if line in seen:
            continue
        if total_chars + len(line) > MAX_PROMPT_SECTION_CHARS:
            break
        seen.add(line)
        lines.append(line)
        total_chars += len(line)
    if len(lines) <= 3:
        return ""
    return "\n".join(lines)
