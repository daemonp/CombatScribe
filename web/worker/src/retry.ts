export const RETRY_BASE_MS = 2000;
export const RETRY_CAP_MS = 60000;

/// Delay before retrying a pull whose load failed with a network error or 5xx.
/// Attempt 1 waits 2 s, then 4 s, 8 s, 16 s, 32 s, then 60 s for every later try.
export function retryDelayMs(attempt: number): number {
  const n = Math.max(1, Math.floor(Number(attempt) || 1));
  return Math.min(RETRY_CAP_MS, RETRY_BASE_MS * Math.pow(2, n - 1));
}
