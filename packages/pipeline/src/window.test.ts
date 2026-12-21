import { describe, expect, it } from 'vitest';
import { searchWindow } from './window';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe('searchWindow', () => {
  it.each([
    [8 * HOUR, 'today'],
    [12 * HOUR, 'today'],
    // 18:00 to 10:00: today may be the calendar day on JSearch and Indeed, so a 16 h gap needs 3days.
    [16 * HOUR, '3days'],
    [24 * HOUR, '3days'],
    [30 * HOUR, '3days'],
    [3 * DAY, '3days'],
    [5 * DAY, 'week'],
    [7 * DAY, 'week'],
    [20 * DAY, 'month'],
    [90 * DAY, 'month'],
  ] as const)('maps %d ms since the last completed run to %s', (ms, window) => {
    expect(searchWindow(ms, 'month')).toBe(window);
  });

  it('never goes past the longest catch-up window', () => {
    expect(searchWindow(20 * DAY, 'week')).toBe('week');
    expect(searchWindow(5 * DAY, 'today')).toBe('today');
    expect(searchWindow(8 * HOUR, 'week')).toBe('today');
  });

  it('uses the longest catch-up window when no run has completed', () => {
    expect(searchWindow(null, 'month')).toBe('month');
    expect(searchWindow(null, '3days')).toBe('3days');
  });
});
