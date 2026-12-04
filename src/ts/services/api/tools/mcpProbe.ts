/**
 * MCP server reachability probing.
 *
 * @remarks
 * Network-facing helpers that decide whether an MCP server URL appears online,
 * honoring the {@link MCP_ASSUME_ONLINE} override and CSP/host restrictions.
 * Split out of {@link ./mcp.ts} so the `fetch`/timeout probing stays separate
 * from the catalog-mutating registration logic; {@link ./mcp.ts} drives these
 * from its availability refresh and re-exports {@link isLocalNetworkUrl}.
 */

import { MCP_ASSUME_ONLINE } from "../../../../config/config.ts";
import { state } from "../../../init/state.ts";
import { logVerbose } from "../../../utils/logger.ts";

interface McpFetchResult {
  status: "ok" | "bad-status" | "timeout" | "error";
  code?: number;
  error?: unknown;
}

const MCP_PING_TIMEOUT_MS = 4000;

/** Hostname suffixes that only resolve on a local or private network. */
const LOCAL_HOST_SUFFIXES = [".localhost", ".local", ".lan", ".home", ".internal", ".intranet", ".home.arpa"];

/** Reports whether a dotted IPv4 address is loopback, private, link-local, CGNAT, or unspecified. */
function isPrivateIpv4(hostname: string): boolean {
  const match = hostname.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) {
    return false;
  }
  const [a, b] = [Number(match[1]), Number(match[2])];
  return a === 0
    || a === 10
    || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168);
}

/** Reports whether an IPv6 literal is loopback, unspecified, unique-local, link-local, or a mapped private IPv4. */
function isPrivateIpv6(hostname: string): boolean {
  if (!hostname.includes(":")) {
    return false;
  }
  if (hostname === "::1" || hostname === "::") {
    return true;
  }
  if (/^f[cd][0-9a-f]{0,2}:/.test(hostname) || /^fe[89ab][0-9a-f]?:/.test(hostname)) {
    return true;
  }
  const mapped = hostname.match(/^::ffff:(.+)$/);
  if (mapped) {
    const tail = mapped[1];
    if (isPrivateIpv4(tail)) {
      return true;
    }
    // The URL parser normalizes ::ffff:a.b.c.d to two hex groups.
    const hex = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hex) {
      const high = parseInt(hex[1], 16);
      const low = parseInt(hex[2], 16);
      return isPrivateIpv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
    }
  }
  return false;
}

/**
 * Reports whether a URL points at a host only reachable from the user's own
 * network: localhost, loopback, private/link-local/CGNAT ranges, private IPv6,
 * local-only suffixes such as `.local`, or a single-label intranet name.
 */
export function isLocalNetworkUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (!hostname) {
      return false;
    }
    if (hostname === "localhost" || LOCAL_HOST_SUFFIXES.some(suffix => hostname.endsWith(suffix))) {
      return true;
    }
    if (isPrivateIpv4(hostname) || isPrivateIpv6(hostname)) {
      return true;
    }
    // A name with no dot (e.g. "nas") only resolves through local DNS.
    return !hostname.includes(".") && !hostname.includes(":");
  } catch {
    return false;
  }
}

/**
 * Probes an MCP server URL for reachability.
 *
 * @returns `true`/`false` once determined, or `null` when the check is skipped
 * (e.g. blocked by host/CSP restrictions) and availability stays unknown.
 */
export async function pingMcpServer(url: string | undefined): Promise<boolean | null> {
  const normalizedUrl = typeof url === "string" ? url : "";
  if (!normalizedUrl) {
    return false;
  }
  if (typeof window !== "undefined" && MCP_ASSUME_ONLINE === true) {
    return true;
  }
  if (!isHostAllowed(normalizedUrl)) {
    logVerbose(`Skipping MCP availability check for ${normalizedUrl} due to CSP restrictions.`);
    return null;
  }
  const corsAttempt = await attemptMcpFetch(normalizedUrl, "cors");
  if (corsAttempt.status === "ok") {
    return true;
  }
  if (corsAttempt.status === "bad-status") {
    return false;
  }
  if (corsAttempt.status === "timeout") {
    return false;
  }

  const noCorsAttempt = await attemptMcpFetch(normalizedUrl, "no-cors");
  if (noCorsAttempt.status === "ok") {
    return true;
  }
  if (noCorsAttempt.status === "bad-status") {
    return false;
  }
  if (noCorsAttempt.status === "timeout") {
    return false;
  }
  if (noCorsAttempt.status === "error") {
    if (state.verboseLogging) {
      console.warn(`MCP availability check failed (${normalizedUrl}) with network error:`, noCorsAttempt.error);
    }
    return false;
  }
  if (state.verboseLogging) {
    console.warn(`MCP availability check failed for ${normalizedUrl}.`);
  }
  return false;
}

/** Performs a single timed `fetch` probe in the given CORS mode. */
async function attemptMcpFetch(url: string, mode: RequestMode): Promise<McpFetchResult> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), MCP_PING_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "GET",
      mode,
      cache: "no-store",
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    if (!response) {
      return { status: "ok" };
    }
    if (response.type === "opaque") {
      return { status: "ok" };
    }
    if (response.status < 500) {
      return { status: "ok" };
    }
    return { status: "bad-status", code: response.status };
  } catch (error) {
    clearTimeout(timeoutId);
    if (error instanceof Error && error.name === "AbortError") {
      return { status: "timeout" };
    }
    if (state.verboseLogging) {
      console.warn(`MCP availability check failed (${mode}) for ${url}:`, error);
    }
    return { status: "error", error };
  }
}

/** Reports whether the URL can be probed at all (it must parse to a host). */
function isHostAllowed(url: string): boolean {
  try {
    const parsed = new URL(url, window.location.origin);
    return Boolean(parsed.hostname);
  } catch (error) {
    console.warn("Failed to parse MCP URL:", url, error);
    return false;
  }
}
