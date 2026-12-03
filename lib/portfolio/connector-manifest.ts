import type { Connector } from "@macrotide/connector-sdk";

// Checks a connector manifest before anything uses it. Its values reach places
// that act on them: `host` and `apiBase` decide which sites the installed
// userscript runs on and talks to, the paths are fetched with the user's broker
// session, and the links are opened by the app. A value of the wrong form is
// refused, not repaired.

const HOST =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/i;
// One leading slash (two would name another host), then no space, quote,
// backslash, angle bracket or control character.
const PATH = /^\/(?!\/)[^\s"'`<>\\\p{Cc}]*$/u;

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function isHttpsUrl(v: string): boolean {
  // Spelled out in full: URL also reads "https:host" and backslashes, which a page
  // would take as a link within the app.
  if (!/^https:\/\/[^\s\p{Cc}/\\][^\s\p{Cc}\\]*$/iu.test(v)) return false;
  try {
    const u = new URL(v);
    return u.protocol === "https:" && !u.username && !u.password;
  } catch {
    return false;
  }
}

/**
 * The connector a parsed manifest describes, or the names of the fields that
 * are missing or malformed. Names only: a manifest holds the broker's identity,
 * which doesn't belong in a log.
 */
export function parseConnectorManifest(
  raw: unknown,
): { connector: Connector } | { problems: string[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { problems: ["manifest"] };
  const o = raw as Record<string, unknown>;
  const host = str(o.host);
  const planPath = str(o.planPath);
  const historyPath = str(o.historyPath);
  // Pending orders are optional — a broker with no pending endpoint omits it.
  const pendingPath = str(o.pendingPath);
  const openUrl = str(o.openUrl);
  const loginUrl = str(o.loginUrl);
  const sourceTag = str(o.sourceTag) || "broker";
  const id = str(o.id) || sourceTag;
  const displayName = str(o.displayName) || "your broker";
  // Response-shape map (data-only); the SDK fills any gaps with its built-in
  // defaults.
  const shape =
    o.shape && typeof o.shape === "object" ? (o.shape as Connector["shape"]) : undefined;
  const apiBase: unknown = shape?.transport?.apiBase;

  const problems: string[] = [];
  if (!HOST.test(host)) problems.push("host");
  if (!PATH.test(planPath)) problems.push("planPath");
  if (!PATH.test(historyPath)) problems.push("historyPath");
  if (pendingPath && !PATH.test(pendingPath)) problems.push("pendingPath");
  if (openUrl && !isHttpsUrl(openUrl)) problems.push("openUrl");
  if (loginUrl && !isHttpsUrl(loginUrl)) problems.push("loginUrl");
  if (apiBase && !(typeof apiBase === "string" && isHttpsUrl(apiBase)))
    problems.push("shape.transport.apiBase");
  for (const [name, value] of Object.entries({ id, sourceTag, displayName })) {
    if (value.length > 100 || /\p{Cc}/u.test(value)) problems.push(name);
  }
  if (problems.length) return { problems };

  return {
    connector: {
      id,
      displayName,
      host: host.toLowerCase(),
      planPath,
      historyPath,
      pendingPath: pendingPath || undefined,
      sourceTag,
      openUrl: openUrl || undefined,
      loginUrl: loginUrl || undefined,
      shape,
    },
  };
}
