"use client";

import useSWR, { mutate as globalMutate, preload, SWRConfig, type SWRConfiguration } from "swr";

/** A refused request: its status, and how long the server asked us to wait, if it did. */
type RequestError = Error & { status?: number; retryAfterMs?: number };

export async function fetcher<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) {
    const err: RequestError = new Error(`Request failed: ${res.status}`);
    err.status = res.status;
    const seconds = Number(res.headers.get("retry-after") ?? Number.NaN);
    if (seconds >= 0) err.retryAfterMs = seconds * 1000;
    throw err;
  }
  return res.json();
}

/**
 * SWR's own retry, except that a server that says when to come back (`Retry-After`) is
 * asked again then and not before: earlier tries would only be refused. The extra
 * second at most keeps a screen's requests from all returning in the same instant.
 */
export const retryWhenAsked: NonNullable<SWRConfiguration["onErrorRetry"]> = (
  err,
  key,
  config,
  revalidate,
  opts,
) => {
  const wait = (err as RequestError | null)?.retryAfterMs;
  if (wait == null) SWRConfig.defaultValue.onErrorRetry(err, key, config, revalidate, opts);
  else setTimeout(revalidate, wait + Math.random() * 1000, opts);
};

export function useResource<T>(key: string | null, config?: SWRConfiguration<T>) {
  return useSWR<T>(key, fetcher, config);
}

/**
 * Warm the SWR cache for a key before any component subscribes to it, so the
 * eventual `useResource(key)` mount renders instantly from cache. Errors are
 * swallowed — a failed prefetch just means the real mount pays the fetch.
 */
export function prefetchResource(key: string) {
  preload(key, fetcher).catch(() => {});
}

export function invalidate(key: string | RegExp) {
  if (typeof key === "string") return globalMutate(key);
  return globalMutate((k) => typeof k === "string" && key.test(k));
}
