// Small HTTP helpers shared by provider adapters: timeout guards that combine
// an outer AbortSignal with header/total deadlines, and error extraction.

import { ApiError } from "../api/types.ts";

export interface Guard {
  signal: AbortSignal;
  headersArrived: () => void;
  done: () => void;
  timeoutReason: () => string | undefined;
}

export function makeGuard(
  outer: AbortSignal | undefined,
  opts: { timeoutMs?: number; headerTimeoutMs?: number },
): Guard {
  const controller = new AbortController();
  let reason: string | undefined;
  const onAbort = (): void => controller.abort();
  if (outer) {
    if (outer.aborted) controller.abort();
    else outer.addEventListener("abort", onAbort, { once: true });
  }
  let headerTimer: ReturnType<typeof setTimeout> | undefined;
  if (opts.headerTimeoutMs) {
    headerTimer = setTimeout(() => {
      reason = `no response headers after ${opts.headerTimeoutMs}ms`;
      controller.abort();
    }, opts.headerTimeoutMs);
  }
  let totalTimer: ReturnType<typeof setTimeout> | undefined;
  if (opts.timeoutMs) {
    totalTimer = setTimeout(() => {
      reason = `request timed out after ${opts.timeoutMs}ms`;
      controller.abort();
    }, opts.timeoutMs);
  }
  return {
    signal: controller.signal,
    headersArrived: () => {
      if (headerTimer) clearTimeout(headerTimer);
      headerTimer = undefined;
    },
    done: () => {
      if (headerTimer) clearTimeout(headerTimer);
      if (totalTimer) clearTimeout(totalTimer);
      outer?.removeEventListener("abort", onAbort);
    },
    timeoutReason: () => reason,
  };
}

export function throwIfGuardTimeout(guard: Guard, outer?: AbortSignal): void {
  const reason = guard.timeoutReason();
  if (reason && !outer?.aborted) throw new ApiError(reason, 408);
  if (outer?.aborted || guard.signal.aborted) throw new DOMException("aborted", "AbortError");
}

export async function errorFromResponse(response: Response): Promise<ApiError> {
  const body = await response.text().catch(() => "");
  let message = `${response.status} ${response.statusText}`;
  try {
    const parsed = JSON.parse(body) as {
      error?: { message?: string } | string;
      message?: string;
    };
    const err = parsed.error;
    const detail = typeof err === "string" ? err : err?.message ?? parsed.message;
    if (detail) message = detail;
  } catch {
    if (body.trim()) message = body.trim().slice(0, 500);
  }
  return new ApiError(message, response.status, body);
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || status >= 500;
}

export function isRetryableError(error: unknown): boolean {
  if (error instanceof ApiError) return isRetryableStatus(error.status);
  if (error instanceof DOMException && error.name === "AbortError") return false;
  // Network failures (fetch rejected) surface as TypeError in Bun/undici.
  return error instanceof TypeError;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException("aborted", "AbortError"));
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("aborted", "AbortError"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/** Retry fn with exponential backoff + jitter. `canRetry` may veto per-error. */
export async function withBackoff<T>(
  fn: (attempt: number) => Promise<T>,
  opts: {
    retries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    signal?: AbortSignal;
    shouldRetry?: (error: unknown) => boolean;
    onRetry?: (attempt: number, error: unknown, delayMs: number) => void;
  } = {},
): Promise<T> {
  const retries = opts.retries ?? 3;
  const base = opts.baseDelayMs ?? 1_000;
  const max = opts.maxDelayMs ?? 30_000;
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      if (attempt >= retries) throw error;
      if (opts.signal?.aborted) throw new DOMException("aborted", "AbortError");
      if (opts.shouldRetry && !opts.shouldRetry(error)) throw error;
      const backoff = Math.min(max, base * 2 ** attempt);
      const delay = Math.round(backoff * (0.75 + Math.random() * 0.5));
      opts.onRetry?.(attempt + 1, error, delay);
      await sleep(delay, opts.signal);
    }
  }
  throw lastError;
}

export function trimBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}
