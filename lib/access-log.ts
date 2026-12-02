import { Server } from "node:http";
import { type RequestInfo, requestInfo } from "./request-info";

// One JSON line on stdout per request, for whatever collects the server's output.
// It answers "who used what, when, from where" and no more: never a query string
// (it can hold codes and search terms), a body, a header or a cookie.

/** Paths whose own text is a credential, with that part left out. */
const SECRET_SEGMENT = /^(\/api\/import\/broker\/userscript\/)[^/]+/;

const TEXT_MAX = 300;

function header(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : (value ?? "")).slice(0, TEXT_MAX);
}

export function loggedPath(url: string | undefined): string {
  const path = (url ?? "/").split(/[?#]/, 1)[0];
  return path.replace(SECRET_SEGMENT, "$1[token]").slice(0, TEXT_MAX);
}

/** Build files and the container's own health check say nothing about use. */
export function isLogged(path: string, info: RequestInfo): boolean {
  if (path.startsWith("/_next/static/")) return false;
  return !(info.ip === "" && info.userAgent === "node");
}

type Emit = (event: string | symbol, ...args: unknown[]) => boolean;

/**
 * Log every request the process serves. Hooks the HTTP server itself, since
 * nothing inside Next sees both a request and the status it ended with.
 */
export function startAccessLog(write: (line: string) => void = (l) => console.log(l)): void {
  const proto = Server.prototype as unknown as { emit: Emit; __accessLog?: true };
  if (proto.__accessLog) return;
  proto.__accessLog = true;
  const emit = proto.emit;
  proto.emit = function (this: Server, event, ...args) {
    if (event !== "request") return emit.call(this, event, ...args);
    const [req, res] = args as [
      import("node:http").IncomingMessage,
      import("node:http").ServerResponse,
    ];
    const started = performance.now();
    const info: RequestInfo = {
      // The address the proxy in front vouches for, as lib/api/rate-limit.ts reads it.
      ip:
        header(req.headers["cf-connecting-ip"]) ||
        header(req.headers["x-forwarded-for"]).split(",")[0].trim(),
      country: header(req.headers["cf-ipcountry"]),
      userAgent: header(req.headers["user-agent"]),
      userId: null,
    };
    const path = loggedPath(req.url);
    if (isLogged(path, info)) {
      res.once("close", () => {
        write(
          JSON.stringify({
            log: "access",
            time: new Date().toISOString(),
            method: req.method,
            path,
            // 499: the visitor left before there was an answer (nginx's code for it).
            status: res.headersSent ? res.statusCode : 499,
            ms: Math.round(performance.now() - started),
            user: info.userId ?? undefined,
            ip: info.ip || undefined,
            country: info.country || undefined,
            ua: info.userAgent || undefined,
          }),
        );
      });
    }
    return requestInfo.run(info, () => emit.call(this, event, ...args));
  };
}
