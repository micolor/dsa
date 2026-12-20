import type { AgentFeedbackReasonCode, AgentMessageFeedback } from '../api/agent';

export interface AgentEvidenceTool {
  step: number;
  tool: string;
  displayName: string;
  argumentsPreview: string;
  success: boolean;
  duration: number | null;
  cached: boolean;
  timeout: boolean;
  guarded: boolean;
  error: string | null;
  timestamp: string;
}

export interface AgentEvidenceGap {
  type: string;
  tool?: string;
  displayName?: string;
  stage?: string;
  message: string;
}

export interface AgentMessageEvidence {
  generatedAt: string;
  tools: AgentEvidenceTool[];
  dataGaps: AgentEvidenceGap[];
}

const FEEDBACK_REASON_CODES: AgentFeedbackReasonCode[] = [
  'wrong_data',
  'outdated_data',
  'missing_data',
  'wrong_analysis',
  'misunderstood',
  'tool_error',
  'too_slow',
  'other',
];

function readString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function readOptionalString(value: unknown): string | undefined {
  const text = readString(value).trim();
  return text || undefined;
}

function readNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

/** Validate and normalize persisted/streamed answer evidence metadata. */
export function parseMessageEvidence(raw: unknown): AgentMessageEvidence | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const generatedAt = readString(record.generated_at) || readString(record.generatedAt);
  const rawTools = Array.isArray(record.tools) ? record.tools : [];
  const rawGaps = Array.isArray(record.data_gaps)
    ? record.data_gaps
    : Array.isArray(record.dataGaps)
      ? record.dataGaps
      : [];

  const tools: AgentEvidenceTool[] = [];
  for (const item of rawTools) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const toolRecord = item as Record<string, unknown>;
    const tool = readString(toolRecord.tool).trim();
    if (!tool) continue;
    const duration = readNumber(toolRecord.duration);
    tools.push({
      step: Math.max(0, Math.floor(readNumber(toolRecord.step) ?? 0)),
      tool,
      displayName: readString(toolRecord.display_name) || readString(toolRecord.displayName) || tool,
      argumentsPreview: readString(toolRecord.arguments) || readString(toolRecord.argumentsPreview),
      success: toolRecord.success !== false,
      duration: duration !== null && duration >= 0 ? duration : null,
      cached: Boolean(toolRecord.cached),
      timeout: Boolean(toolRecord.timeout),
      guarded: Boolean(toolRecord.guarded),
      error: readOptionalString(toolRecord.error) ?? null,
      timestamp: readString(toolRecord.timestamp) || generatedAt,
    });
  }

  const dataGaps: AgentEvidenceGap[] = [];
  for (const item of rawGaps) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const gapRecord = item as Record<string, unknown>;
    const message = readString(gapRecord.message).trim();
    const type = readString(gapRecord.type).trim() || 'data_gap';
    if (!message && !type) continue;
    dataGaps.push({
      type,
      message: message || '相关数据可能缺失',
      ...(readOptionalString(gapRecord.tool) ? { tool: readOptionalString(gapRecord.tool) as string } : {}),
      ...(readOptionalString(gapRecord.display_name) || readOptionalString(gapRecord.displayName)
        ? { displayName: readOptionalString(gapRecord.display_name) ?? readOptionalString(gapRecord.displayName) }
        : {}),
      ...(readOptionalString(gapRecord.stage) ? { stage: readOptionalString(gapRecord.stage) as string } : {}),
    });
  }

  if (tools.length === 0 && dataGaps.length === 0) return undefined;
  return { generatedAt, tools, dataGaps };
}

/** Validate and normalize persisted/returned message feedback into camelCase. */
export function parseAgentMessageFeedback(
  raw: unknown,
  fallbackMessageId?: string | number,
): AgentMessageFeedback | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const rating = readString(record.rating).trim().toLowerCase();
  if (rating !== 'up' && rating !== 'down') return undefined;
  const messageIdRaw = record.message_id ?? record.messageId ?? fallbackMessageId;
  const messageId = typeof messageIdRaw === 'number'
    ? messageIdRaw
    : Number.parseInt(String(messageIdRaw ?? ''), 10);
  if (!Number.isFinite(messageId) || messageId <= 0) return undefined;
  const rawReason = readOptionalString(record.reason_code ?? record.reasonCode);
  const reasonCode = rawReason && FEEDBACK_REASON_CODES.includes(rawReason as AgentFeedbackReasonCode)
    ? (rawReason as AgentFeedbackReasonCode)
    : null;
  return {
    messageId,
    sessionId: readString(record.session_id) || readString(record.sessionId),
    rating,
    reasonCode,
    comment: readOptionalString(record.comment) ?? null,
    createdAt: readOptionalString(record.created_at ?? record.createdAt) ?? null,
    updatedAt: readOptionalString(record.updated_at ?? record.updatedAt) ?? null,
  };
}
