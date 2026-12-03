// The app's public origin, shared by the auth server and the MCP route. Pure so
// both server modules and tests can read it without loading better-auth.
import { MCP_PATH } from "@/lib/mcp/scopes";

export function baseURL(): string {
  return process.env.PUBLIC_APP_URL?.replace(/\/$/, "") ?? "http://localhost:3000";
}

/** The MCP protected-resource identifier: the endpoint URL clients connect to. */
export function mcpResource(): string {
  return `${baseURL()}${MCP_PATH}`;
}

/** Whether a URL's hostname is this machine itself. */
export function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || /^127(\.\d{1,3}){3}$/.test(hostname);
}

/**
 * Why the MCP resource URL can't be served, or null when it can. MCP OAuth
 * requires HTTPS (plain HTTP only on a loopback host for development), and the
 * auth plugins throw at startup on anything else, so a self-hosted instance on
 * a plain-HTTP LAN address runs with connected apps turned off instead.
 */
export function mcpResourceProblem(resource = mcpResource()): string | null {
  let url: URL;
  try {
    url = new URL(resource);
  } catch {
    return "PUBLIC_APP_URL is not an absolute URL";
  }
  if (url.username || url.password) return "PUBLIC_APP_URL must not contain credentials";
  if (resource.includes("?") || resource.includes("#"))
    return "PUBLIC_APP_URL must not contain a query or fragment";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname)))
    return "PUBLIC_APP_URL must use HTTPS (plain HTTP only on localhost)";
  return null;
}

/** Whether connected apps (the MCP endpoint and its OAuth server) are on. */
export function mcpEnabled(): boolean {
  return mcpResourceProblem() === null;
}
