import { describe, it, expect, vi } from "vitest";

// ------------------------------------------------------------------
// Anthropic adapter. Everything here runs against a mocked fetch — the
// Anthropic SDK client is built with `fetch: globalThis.fetch` (CLIENT_OPTS),
// same as the OpenAI adapter, so this is the exact request/response boundary
// a live call crosses.
//
// The bug this guards against: since 2026-09-23, every forced-web-search
// Anthropic call routed through Concentrate 400s with
// `tool_choice references function "web_search" which is not present in
// tools` — the gateway drops the tool definition it forwards but still
// relays our tool_choice. It is deterministic (the identical body 400s every
// time), so a run that asked for a grounded answer lost the ask outright
// instead of getting an ungrounded one. See isToolChoiceMismatch.
// ------------------------------------------------------------------

let currentFetch: (url: unknown, init?: unknown) => Promise<Response> = async () => {
  throw new Error("test made an unmocked network call");
};
vi.stubGlobal("fetch", (url: unknown, init?: unknown) => currentFetch(url, init));

const { runQuery, humanError, verifyKey } = await import("./index");

const KEY = "sk-ant-test-key";

/** Queue of {status, body} responses; the last repeats once exhausted. */
let calls: { url: string; body: Record<string, any> }[] = [];
function mockFetch(...responses: { status?: number; body: unknown }[]) {
  calls = [];
  let i = 0;
  currentFetch = async (url, init) => {
    const req = init as { body?: string } | undefined;
    calls.push({ url: String(url), body: req?.body ? JSON.parse(req.body) : {} });
    const r = responses[Math.min(i++, responses.length - 1)];
    return new Response(JSON.stringify(r.body), {
      status: r.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };
}

function textOk(text: string, citations: { url: string; title?: string }[] = []) {
  return {
    content: [
      {
        type: "text",
        text,
        citations: citations.map((c) => ({ url: c.url, title: c.title ?? null })),
      },
    ],
    usage: { input_tokens: 10, output_tokens: 20 },
  };
}

// Concentrate's actual shape: an Anthropic-style error envelope, wrapped in
// the SDK's own `${status} ${body}` message. Matches the raw payload recorded
// live on attrs.ops.message.
const TOOL_CHOICE_MISMATCH = {
  status: 400,
  body: {
    error: {
      code: "invalid_prompt",
      message: 'tool_choice references function "web_search" which is not present in tools',
    },
  },
};

describe("anthropic runQuery with web search — tool_choice mismatch fallback", () => {
  it("retries once without a forced tool_choice and answers instead of failing the ask", async () => {
    mockFetch(TOOL_CHOICE_MISMATCH, { body: textOk("an answer without a mandated search") });

    const res = await runQuery({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      apiKey: KEY,
      route: { router: "concentrate", baseUrl: null },
      prompt: "q",
      webSearch: true,
    });

    expect(res.text).toBe("an answer without a mandated search");
    expect(res.fallback).toBe("tool_choice_mismatch");
    // Exactly two attempts: the forced call that 400s, and one unforced retry
    // — never an open-ended loop.
    expect(calls).toHaveLength(2);
    expect(calls[0].body.tool_choice).toEqual({ type: "tool", name: "web_search" });
    // Still offers the tool on retry — only the forcing is dropped.
    expect(calls[1].body.tools).toEqual(calls[0].body.tools);
    expect(calls[1].body.tool_choice).toBeUndefined();
  });

  it("does not retry a plain 400 that isn't the tool_choice shape", async () => {
    mockFetch({ status: 400, body: { error: { code: "invalid_request_error", message: "bad request" } } });

    const err = await runQuery({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      apiKey: KEY,
      route: { router: "concentrate", baseUrl: null },
      prompt: "q",
      webSearch: true,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    expect(calls).toHaveLength(1);
  });

  it("does not retry when the mismatch happens on a direct (unrouted) call either", async () => {
    // The incident is Concentrate-only in practice, but the fallback reacts to
    // the error shape, not the route — so it also covers a direct call if
    // Anthropic itself ever produced this shape.
    mockFetch(TOOL_CHOICE_MISMATCH, { body: textOk("answered direct") });

    const res = await runQuery({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      apiKey: KEY,
      prompt: "q",
      webSearch: true,
    });

    expect(res.text).toBe("answered direct");
    expect(res.fallback).toBe("tool_choice_mismatch");
    expect(calls).toHaveLength(2);
  });

  it("surfaces a 401 immediately as an invalid key, without retrying", async () => {
    mockFetch({ status: 401, body: { error: { type: "authentication_error", message: "bad key" } } });

    const err = await runQuery({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      apiKey: KEY,
      route: { router: "concentrate", baseUrl: null },
      prompt: "q",
      webSearch: true,
    }).catch((e) => e);

    expect(humanError(err)).toBe("Invalid API key.");
    expect(calls).toHaveLength(1);
  });

  it("a normal grounded answer carries no fallback marker", async () => {
    mockFetch({ body: textOk("normal answer", [{ url: "https://example.com", title: "Example" }]) });

    const res = await runQuery({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      apiKey: KEY,
      route: { router: "concentrate", baseUrl: null },
      prompt: "q",
      webSearch: true,
    });

    expect(res.fallback).toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});

describe("verifyKey for an unscoped Claude key", () => {
  // Saving the key showed the raw 400 body, status code and all, including an
  // instruction to send an anthropic-workspace-id header. This client never
  // sends that header, so the sentence names the fix a person can actually do:
  // generate a workspace key in the Anthropic Console.
  it("tells the user to generate a workspace key instead of showing the JSON body", async () => {
    mockFetch({
      status: 400,
      body: {
        type: "error",
        error: {
          type: "invalid_request_error",
          message:
            "This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header with the ID of the workspace to use. Add the header, or use an API key that is scoped to a workspace.",
        },
        request_id: null,
      },
    });

    const res = await verifyKey("anthropic", KEY);

    expect(res).toEqual({
      ok: false,
      error:
        "This key isn't linked to a workspace. Please generate a workspace key in the Anthropic Console and paste it here.",
    });
  });
});

describe("humanError for an Anthropic account out of credit", () => {
  // Every scheduled run on an exhausted own key recorded the raw 400 body,
  // status code and JSON included, as its error.
  it("says the account is out of credit instead of showing the JSON body", async () => {
    mockFetch({
      status: 400,
      body: {
        type: "error",
        error: {
          type: "invalid_request_error",
          message:
            "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
        },
        request_id: null,
      },
    });

    const res = await verifyKey("anthropic", KEY);

    expect(res).toEqual({
      ok: false,
      error: "This Anthropic account is out of credit. Add credits in the Anthropic Console under Plans & Billing, then run again.",
    });
  });
});

// --- Gateway 5xx -------------------------------------------------------------
//
// Seen live 2026-10-26: Concentrate answered every routed request with a 502 in
// ~90ms for about 30 seconds. The forced call runs with the SDK's retries off
// (see the tool_choice fallback above), so one 502 lost the ask outright.

describe("anthropic runQuery with web search — gateway 5xx", () => {
  const BAD_GATEWAY = { status: 502, body: { error: { message: "Bad Gateway" } } };

  it("waits out a gateway 502 instead of losing the ask", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      mockFetch(BAD_GATEWAY, BAD_GATEWAY, { body: textOk("answered after the blip") });
      const pending = runQuery({
        provider: "anthropic",
        model: "claude-sonnet-4-5",
        apiKey: KEY,
        route: { router: "concentrate", baseUrl: null },
        prompt: "q",
        webSearch: true,
      });
      await vi.runAllTimersAsync();
      const res = await pending;

      expect(res.text).toBe("answered after the blip");
      expect(res.fallback).toBeUndefined();
      expect(calls).toHaveLength(3);
      // Every retry is still the forced, grounded request.
      expect(calls[2].body.tool_choice).toEqual({ type: "tool", name: "web_search" });
    } finally {
      vi.useRealTimers();
    }
  });

  // Seen live 2026-12-07: the same kind of blip arrived as dropped
  // connections (undici's bare `TypeError: terminated`) with no status at all.
  it("waits out a dropped connection instead of losing the ask", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      calls = [];
      let n = 0;
      currentFetch = async (url, init) => {
        calls.push({ url: String(url), body: JSON.parse((init as { body: string }).body) });
        if (n++ === 0) throw new TypeError("terminated");
        return new Response(JSON.stringify(textOk("answered after the drop")), {
          headers: { "content-type": "application/json" },
        });
      };
      const pending = runQuery({
        provider: "anthropic",
        model: "claude-sonnet-5",
        apiKey: KEY,
        route: { router: "concentrate", baseUrl: null },
        prompt: "q",
        webSearch: true,
      });
      await vi.runAllTimersAsync();
      const res = await pending;

      expect(res.text).toBe("answered after the drop");
      expect(calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not start a retry that cannot land before the run's deadline", async () => {
    mockFetch(BAD_GATEWAY, { body: textOk("never asked") });
    const err = await runQuery({
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      apiKey: KEY,
      route: { router: "concentrate", baseUrl: null },
      prompt: "q",
      webSearch: true,
      deadlineMs: Date.now() + 5_000,
    }).catch((e) => e);

    expect(err).toMatchObject({ status: 502 });
    expect(calls).toHaveLength(1);
  });
});
