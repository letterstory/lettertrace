import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

// ==================================================================
// Where a self-hosted router base URL may point.
//
// The base URL is user input that our server then sends requests to (with the
// user's key), both when the key is saved and on every monitored run. Left
// open, that is a server-side request forgery primitive: a signed-in user can
// aim our server at loopback, the cloud metadata service, or anything else on
// the private network it runs in. So the URL must be https AND every address
// its host resolves to must be public.
//
// Self-hosted deployments that run their gateway on a private network can opt
// out with LETTERTRACE_ALLOW_PRIVATE_ROUTER_URLS=1.
// ==================================================================

export type RouterUrlCheck = { ok: true; url: string } | { ok: false; message: string };

function privateUrlsAllowed(): boolean {
  return process.env.LETTERTRACE_ALLOW_PRIVATE_ROUTER_URLS === "1";
}

function ipv4Parts(ip: string): number[] | null {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts;
}

function isPublicIPv4(ip: string): boolean {
  const p = ipv4Parts(ip);
  if (!p) return false;
  const [a, b] = p;
  if (a === 0 || a === 10 || a === 127) return false; // this-network, private, loopback
  if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT
  if (a === 169 && b === 254) return false; // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // private
  if (a === 192 && b === 168) return false; // private
  if (a === 192 && b === 0 && (p[2] === 0 || p[2] === 2)) return false; // IETF, TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a === 198 && b === 51 && p[2] === 100) return false; // TEST-NET-2
  if (a === 203 && b === 0 && p[2] === 113) return false; // TEST-NET-3
  if (a >= 224) return false; // multicast, reserved, broadcast
  return true;
}

function isPublicIPv6(ip: string): boolean {
  const lower = ip.toLowerCase().replace(/^\[|\]$/g, "");
  // IPv4-mapped / -compatible forms carry an IPv4 address: judge that.
  const mapped = lower.match(/^::(?:ffff:(?:0:)?)?(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPublicIPv4(mapped[1]);
  const hexMapped = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMapped) {
    const hi = parseInt(hexMapped[1], 16);
    const lo = parseInt(hexMapped[2], 16);
    return isPublicIPv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  if (lower === "::" || lower === "::1") return false;
  const first = parseInt(lower.split(":")[0] || "0", 16);
  if ((first & 0xfe00) === 0xfc00) return false; // unique local fc00::/7
  if ((first & 0xffc0) === 0xfe80) return false; // link-local fe80::/10
  if ((first & 0xff00) === 0xff00) return false; // multicast
  if (lower.startsWith("64:ff9b:")) return false; // NAT64 can reach private v4
  if (lower.startsWith("2001:db8:")) return false; // documentation
  return true;
}

/** True when `ip` is a literal address on the public internet. */
export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip.replace(/^\[|\]$/g, ""));
  if (family === 4) return isPublicIPv4(ip);
  if (family === 6) return isPublicIPv6(ip);
  return false;
}

const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".localdomain", ".home.arpa"];

/**
 * Validate a router base URL: https, and a host that resolves only to public
 * addresses. Returns the normalized URL (no trailing slash) or a message for
 * the user.
 */
export async function checkRouterBaseUrl(raw: string): Promise<RouterUrlCheck> {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return { ok: false, message: "That base URL isn't a valid URL." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, message: "A router base URL must use https: your API key is sent to it." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, message: "A router base URL can't include a username or password." };
  }
  const url = parsed.toString().replace(/\/+$/, "");
  if (privateUrlsAllowed()) return { ok: true, url };

  const notPublic: RouterUrlCheck = {
    ok: false,
    message: "A router base URL must point at a public internet address.",
  };
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "localhost" || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) return notPublic;

  if (isIP(host)) return isPublicAddress(host) ? { ok: true, url } : notPublic;

  let addresses: { address: string }[];
  try {
    addresses = await lookup(host, { all: true, verbatim: true });
  } catch {
    return { ok: false, message: "Couldn't find that base URL's host." };
  }
  if (addresses.length === 0 || addresses.some((a) => !isPublicAddress(a.address))) return notPublic;
  return { ok: true, url };
}
