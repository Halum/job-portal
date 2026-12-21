import { describe, expect, it } from 'vitest';
import { parseMergeAnswer } from './ai-merge';

describe('parseMergeAnswer keeps what it needs instead of rejecting', () => {
  it('reads an answer whose reason is over 300 characters', () => {
    expect(parseMergeAnswer(JSON.stringify({ same: true, reason: 'r'.repeat(301) }))).toEqual({
      same: true,
      reason: 'r'.repeat(300),
    });
  });

  it('still rejects an answer without the verdict', () => {
    expect(() => parseMergeAnswer('{"reason":"same title"}')).toThrow();
  });
});
