import { SEARCH_WINDOWS, type SearchWindow } from '@job-portal/discovery';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/**
 * The longest gap each window is used for, in the order of SEARCH_WINDOWS. Only LinkedIn documents today as the last
 * 24 hours, JSearch and Indeed may read it as the calendar day, so today is used only for gaps of up to 12 hours.
 */
const COVERS_MS: Record<SearchWindow, number> = {
  today: 12 * HOUR_MS,
  '3days': 3 * DAY_MS,
  week: 7 * DAY_MS,
  month: 30 * DAY_MS,
};

/**
 * The Search window of a run: the smallest window that covers the time since the last completed run, never past
 * `longest`; null (no completed run yet) means `longest`.
 */
export function searchWindow(
  sinceLastCompletedMs: number | null,
  longest: SearchWindow,
): SearchWindow {
  if (sinceLastCompletedMs === null) return longest;
  const cap = SEARCH_WINDOWS.indexOf(longest);
  const fits = SEARCH_WINDOWS.findIndex((w) => COVERS_MS[w] >= sinceLastCompletedMs);
  return SEARCH_WINDOWS[fits === -1 ? cap : Math.min(fits, cap)] ?? longest;
}
