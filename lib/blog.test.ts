import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const COLLECTION = "col-1";

function post(slug: string, extra: Record<string, unknown> = {}) {
  return { slug, collection_id: COLLECTION, title: slug, content: "<p>x</p>", ...extra };
}

describe("listPosts", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("LETTERBRACE_API_KEY", "key");
    vi.stubEnv("BLOG_COLLECTION_ID", COLLECTION);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("walks every cursor page and keeps posts the list returns without a body", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      const cursor = new URL(url).searchParams.get("cursor");
      const body = cursor
        ? { items: [post("b", { content: null }), post("a")], has_more: false, next_cursor: null }
        : { items: [post("a"), post("c")], has_more: true, next_cursor: "page-2" };
      return new Response(JSON.stringify(body), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { listPosts } = await import("./blog");
    const slugs = (await listPosts()).map((p) => p.slug);

    expect(slugs).toEqual(["a", "c", "b"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps the pages already read when a later page fails", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ items: [post("a")], has_more: true, next_cursor: "p2" })),
      )
      .mockResolvedValueOnce(new Response("nope", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    const { listPosts } = await import("./blog");
    expect((await listPosts()).map((p) => p.slug)).toEqual(["a"]);
  });
});
