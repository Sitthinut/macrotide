import { AsyncLocalStorage } from "node:async_hooks";

// Facts about the HTTP request being served, for the log lines that mention it.
// instrumentation.ts opens one store per request; code deep in a handler can read
// the visitor's address, or say who they turned out to be. On globalThis because
// Next bundles instrumentation and routes separately, so a module-level variable
// would be two.

export interface RequestInfo {
  ip: string;
  country: string;
  userAgent: string;
  /** The signed-in user, once something resolved them. */
  userId: string | null;
}

const key = Symbol.for("macrotide.request-info");
const store = globalThis as unknown as { [key]?: AsyncLocalStorage<RequestInfo> };
store[key] ??= new AsyncLocalStorage<RequestInfo>();

export const requestInfo: AsyncLocalStorage<RequestInfo> = store[key];

/** Remember who the current request belongs to. */
export function noteRequestUser(userId: string): void {
  const info = requestInfo.getStore();
  if (info) info.userId = userId;
}
