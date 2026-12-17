import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:dns/promises", () => ({
  lookup: vi.fn(async (host: string) => {
    const table: Record<string, string[]> = {
      "gateway.example.com": ["93.184.216.34"],
      "rebind.example.com": ["93.184.216.34", "169.254.169.254"],
      "v6private.example.com": ["fd00::1"],
    };
    const hit = table[host];
    if (!hit) throw new Error("ENOTFOUND");
    return hit.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  }),
}));

import { checkRouterBaseUrl, isPublicAddress } from "@/lib/router-url";

describe("isPublicAddress", () => {
  it.each([
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1",
    "0.0.0.0", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "224.0.0.1",
  ])("rejects %s", (ip) => expect(isPublicAddress(ip)).toBe(false));

  it.each(["93.184.216.34", "8.8.8.8", "2606:4700:4700::1111"])("accepts %s", (ip) =>
    expect(isPublicAddress(ip)).toBe(true),
  );
});

describe("checkRouterBaseUrl", () => {
  afterEach(() => {
    delete process.env.LETTERTRACE_ALLOW_PRIVATE_ROUTER_URLS;
  });

  it("accepts a public https host and drops the trailing slash", async () => {
    expect(await checkRouterBaseUrl("https://gateway.example.com/v1/")).toEqual({
      ok: true,
      url: "https://gateway.example.com/v1",
    });
  });

  it.each([
    "http://gateway.example.com",
    "https://localhost/v1",
    "https://foo.internal",
    "https://169.254.169.254/latest",
    "https://[::1]/v1",
    "https://127.0.0.1:8443",
    "https://rebind.example.com",
    "https://v6private.example.com",
    "https://nowhere.example.com",
    "https://user:pw@gateway.example.com",
    "not a url",
  ])("rejects %s", async (raw) => {
    expect((await checkRouterBaseUrl(raw)).ok).toBe(false);
  });

  it("lets a self-hosted deployment opt in to private addresses", async () => {
    process.env.LETTERTRACE_ALLOW_PRIVATE_ROUTER_URLS = "1";
    expect((await checkRouterBaseUrl("https://10.0.0.5/v1")).ok).toBe(true);
    expect((await checkRouterBaseUrl("http://10.0.0.5/v1")).ok).toBe(false);
  });
});
