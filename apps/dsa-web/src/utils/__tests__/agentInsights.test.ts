import { describe, expect, it } from 'vitest';
import { parseAgentMessageFeedback, parseMessageEvidence } from '../agentInsights';

describe('agentInsights parsers', () => {
  it('normalizes answer evidence tools and data gaps', () => {
    const evidence = parseMessageEvidence({
      generated_at: '2026-12-20T10:00:00+08:00',
      tools: [
        {
          step: 1,
          tool: 'get_realtime_quote',
          display_name: '获取实时行情',
          arguments: '{"stock_code":"600519"}',
          success: true,
          duration: 0.5,
          cached: true,
          timestamp: '2026-12-20T09:59:58+08:00',
        },
        { tool: '', success: true },
        {
          step: 2,
          tool: 'search_stock_news',
          success: false,
          timeout: true,
          error: 'timeout',
        },
      ],
      data_gaps: [
        { type: 'tool_timeout', display_name: '搜索股票新闻', message: '工具调用超时' },
        { type: 'pipeline_timeout', message: '' },
      ],
    });

    expect(evidence).toBeDefined();
    expect(evidence?.tools).toHaveLength(2);
    expect(evidence?.tools[0]).toMatchObject({
      displayName: '获取实时行情',
      argumentsPreview: '{"stock_code":"600519"}',
      cached: true,
      duration: 0.5,
    });
    expect(evidence?.tools[1]).toMatchObject({
      displayName: 'search_stock_news',
      success: false,
      timeout: true,
      error: 'timeout',
    });
    expect(evidence?.dataGaps).toHaveLength(2);
    expect(evidence?.dataGaps[0].displayName).toBe('搜索股票新闻');
    expect(evidence?.dataGaps[1].message).toBe('相关数据可能缺失');
  });

  it('returns undefined for empty or invalid evidence', () => {
    expect(parseMessageEvidence(null)).toBeUndefined();
    expect(parseMessageEvidence({ tools: [], data_gaps: [] })).toBeUndefined();
  });

  it('normalizes persisted feedback from snake_case payloads', () => {
    expect(parseAgentMessageFeedback({
      message_id: 42,
      session_id: 's1',
      rating: 'down',
      reason_code: 'wrong_data',
      comment: '价格不对',
    })).toEqual({
      messageId: 42,
      sessionId: 's1',
      rating: 'down',
      reasonCode: 'wrong_data',
      comment: '价格不对',
      createdAt: null,
      updatedAt: null,
    });
    expect(parseAgentMessageFeedback({ rating: 'bad' })).toBeUndefined();
    expect(parseAgentMessageFeedback({ rating: 'up', reason_code: 'wrong_data' }, '7')).toMatchObject({
      messageId: 7,
      reasonCode: 'wrong_data',
    });
  });
});
