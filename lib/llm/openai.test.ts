import { describe, it, expect, vi } from "vitest";

// ------------------------------------------------------------------
// OpenAI adapter. Everything here runs against a mocked fetch — the point is
// the request we build and the responses we survive, not OpenAI's behaviour.
// Live behaviour is probed separately (scripts/probe-openai-models.ts).
//
// The bugs this is guarding against are the ones the 2026-08-18 gpt-5.6 probes
// surfaced: a chat call carrying a max-tokens field the model family rejects,
// a grounded answer that comes back incomplete or empty and would be stored as
// a measurement, and an expensive deterministic failure being retried and
// re-billed as if it were transient.
// ------------------------------------------------------------------

// The SDK-backed chat path captures globalThis.fetch once, at module load
// (CLIENT_OPTS), so the mock has to be a stable delegator installed BEFORE the
// adapter is imported; each test then swaps what it delegates to.
let currentFetch: (url: unknown, init?: unknown) => Promise<Response> = async () => {
  throw new Error("test made an unmocked network call");
};
vi.stubGlobal("fetch", (url: unknown, init?: unknown) => currentFetch(url, init));

const { runQuery, humanError } = await import("./index");

const KEY = "sk-test-key";

/** Queue of {status, body} responses; the last repeats once exhausted. A fresh
 *  Response is constructed per call — bodies can only be read once. */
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

/** A successful Responses-API body, shaped the way the 5.6 models answer:
 *  web_search_call and reasoning items (no content) ahead of the message. */
function responsesOk(
  text: string,
  annotations: { url?: string; title?: string }[] = [],
  extra: Record<string, unknown> = {},
) {
  return {
    status: "completed",
    output: [
      { type: "web_search_call", status: "completed", action: { type: "search" } },
      { type: "reasoning", summary: [] },
      { type: "message", content: [{ type: "output_text", text, annotations }] },
    ],
    usage: { total_tokens: 42 },
    ...extra,
  };
}

function chatOk(text: string, totalTokens = 21) {
  return {
    choices: [{ message: { role: "assistant", content: text } }],
    usage: { total_tokens: totalTokens },
  };
}

// --- Grounded path (Responses API) — request shape --------------------------

describe("openai runQuery with web search — request shape", () => {
  it("posts to the Responses API with the browse forced", async () => {
    mockFetch({ body: responsesOk("answer") });
    await runQuery({ provider: "openai", model: "gpt-5.6-sol", apiKey: KEY, prompt: "q", webSearch: true });

    expect(calls[0].url).toBe("https://api.openai.com/v1/responses");
    expect(calls[0].body.model).toBe("gpt-5.6-sol");
    expect(calls[0].body.tools).toEqual([{ type: "web_search_preview" }]);
    expect(calls[0].body.tool_choice).toEqual({ type: "web_search_preview" });
    expect(calls[0].body.input).toBe("q");
    expect(calls[0].body.max_output_tokens).toBeGreaterThan(0);
  });

  it("routes through Concentrate's Responses mirror with the router slug, body otherwise identical", async () => {
    mockFetch({ body: responsesOk("answer") });
    await runQuery({
      provider: "openai",
      model: "gpt-5.6-sol",
      apiKey: KEY,
      route: { router: "concentrate", baseUrl: null },
      prompt: "q",
      webSearch: true,
    });

    expect(calls[0].url).toBe("https://api.concentrate.ai/v1/responses");
    expect(calls[0].body.model).toBe("openai/gpt-5.6-sol");
    expect(calls[0].body.tool_choice).toEqual({ type: "web_search_preview" });
  });
});

// --- Grounded path — response parsing ---------------------------------------

describe("openai runQuery with web search — parsing", () => {
  it("collects text and cited sources across output items, skipping tool/reasoning items", async () => {
    mockFetch({
      body: responsesOk("the answer", [
        { url: "https://www.example.com/a", title: "A" },
        { url: "https://example.com/a", title: "dupe of A" },
        { url: "https://other.org/b", title: "B" },
        { url: "javascript:alert(1)", title: "unsafe" },
      ]),
    });
    const res = await runQuery({ provider: "openai", model: "gpt-4o", apiKey: KEY, prompt: "q", webSearch: true });

    expect(res.text).toBe("the answer");
    expect(res.tokens).toBe(42);
    // www stripped for the domain, per-URL dedupe keeps both distinct URLs of
    // example.com, the javascript: citation is dropped entirely.
    expect(res.sources.map((s) => s.url)).toEqual([
      "https://www.example.com/a",
      "https://example.com/a",
      "https://other.org/b",
    ]);
    expect(res.sources[0].domain).toBe("example.com");
  });

  it("returns zero sources for a searched-but-uncited answer rather than failing it", async () => {
    // Measured on gpt-5.6-luna: a forced browse can complete its searches and
    // still attach no url_citation annotations. The answer is still grounded;
    // there is nothing to fall back to (web_search_call carries only queries).
    mockFetch({ body: responsesOk("uncited but real answer") });
    const res = await runQuery({ provider: "openai", model: "gpt-5.6-luna", apiKey: KEY, prompt: "q", webSearch: true });

    expect(res.text).toBe("uncited but real answer");
    expect(res.sources).toEqual([]);
  });

  it("sums input+output tokens when total_tokens is absent", async () => {
    const body = responsesOk("answer");
    body.usage = { input_tokens: 30, output_tokens: 12 } as never;
    mockFetch({ body });
    const res = await runQuery({ provider: "openai", model: "gpt-4o", apiKey: KEY, prompt: "q", webSearch: true });

    expect(res.tokens).toBe(42);
  });
});

// --- Grounded path — the answers that must fail loudly ----------------------

describe("openai runQuery with web search — unmeasurable answers", () => {
  it("fails an incomplete answer instead of storing the fragment, without retrying", async () => {
    // Reasoning draws from max_output_tokens on the 5.6 models, so a spent
    // budget ends the response with status "incomplete" and fragment text.
    mockFetch({
      body: responsesOk("truncated fragm", [], {
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
      }),
    });
    await expect(
      runQuery({ provider: "openai", model: "gpt-5.6-sol", apiKey: KEY, prompt: "q", webSearch: true }),
    ).rejects.toThrow(/stopped before finishing.*max_output_tokens/);
    // Deterministic and already billed (30-60k tokens on 5.6) — one attempt only.
    expect(calls).toHaveLength(1);
  });

  it("names Gemini, not OpenAI, when routed AI Overviews runs out of budget", async () => {
    // Routed Gemini (AI Overviews included) shares this Responses path, so the
    // error has to say which model stopped or the alert points at the wrong vendor.
    mockFetch({
      body: responsesOk("truncated fragm", [], {
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
      }),
    });
    await expect(
      runQuery({
        provider: "google",
        model: "google-ai-overviews",
        apiKey: KEY,
        route: { router: "concentrate", baseUrl: null },
        prompt: "q",
        webSearch: true,
      }),
    ).rejects.toThrow(/^Gemini stopped before finishing.*max_output_tokens/);
    // The search-query rewrite goes first, ungrounded; the answer is the last call.
    expect(calls[0].url).toBe("https://api.concentrate.ai/v1/chat/completions");
    expect(calls[calls.length - 1].url).toBe("https://api.concentrate.ai/v1/responses");
  });

  it("fails an empty answer instead of storing it, without retrying", async () => {
    mockFetch({ body: responsesOk("") });
    await expect(
      runQuery({ provider: "openai", model: "gpt-4o", apiKey: KEY, prompt: "q", webSearch: true }),
    ).rejects.toThrow(/empty answer/);
    expect(calls).toHaveLength(1);
  });

  it("asks routed Gemini once more when it completes with no text, and meters both calls", async () => {
    // Concentrate's Gemini Flash now and then completes with an empty message,
    // never twice on one prompt; without the second ask the prompt's answer is
    // lost for the whole cycle while the run still reads completed.
    mockFetch({ body: responsesOk("") }, { body: responsesOk("the answer") });
    const res = await runQuery({
      provider: "google",
      model: "gemini-flash-latest",
      apiKey: KEY,
      route: { router: "concentrate", baseUrl: null },
      prompt: "q",
      webSearch: true,
    });

    expect(res.text).toBe("the answer");
    expect(res.tokens).toBe(84);
    const answers = calls.filter((c) => c.url === "https://api.concentrate.ai/v1/responses");
    expect(answers).toHaveLength(2);
  });

  it("fails routed Gemini's empty answer after the one extra ask", async () => {
    mockFetch({ body: responsesOk("") });
    await expect(
      runQuery({
        provider: "google",
        model: "gemini-flash-latest",
        apiKey: KEY,
        route: { router: "concentrate", baseUrl: null },
        prompt: "q",
        webSearch: true,
      }),
    ).rejects.toThrow(/^Gemini returned an empty answer/);
    const answers = calls.filter((c) => c.url === "https://api.concentrate.ai/v1/responses");
    expect(answers).toHaveLength(2);
  });
});

// --- Grounded path — transport ----------------------------------------------

describe("openai runQuery with web search — transport", () => {
  it("retries a 5xx and succeeds on the next attempt", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      mockFetch({ status: 502, body: { error: { message: "bad gateway" } } }, { body: responsesOk("answer") });
      const pending = runQuery({ provider: "openai", model: "gpt-4o", apiKey: KEY, prompt: "q", webSearch: true });
      await vi.runAllTimersAsync();
      const res = await pending;

      expect(res.text).toBe("answer");
      expect(calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // Seen live 2026-10-26: Concentrate 502'd every routed request for about 30
  // seconds. Three back-to-back attempts all landed inside that window, so the
  // retries have to wait long enough to outlast it, not fire within ~300ms.
  it("spaces its 5xx retries far enough apart to outlast a gateway blip", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    try {
      const blipEndsAt = Date.now() + 30_000;
      calls = [];
      currentFetch = async (url, init) => {
        calls.push({ url: String(url), body: JSON.parse((init as { body: string }).body) });
        const down = Date.now() < blipEndsAt;
        return new Response(JSON.stringify(down ? { error: { message: "Bad Gateway" } } : responsesOk("answer")), {
          status: down ? 502 : 200,
          headers: { "content-type": "application/json" },
        });
      };
      const pending = runQuery({
        provider: "google",
        model: "gemini-flash-latest",
        apiKey: KEY,
        route: { router: "concentrate", baseUrl: null },
        prompt: "q",
        webSearch: true,
      });
      await vi.runAllTimersAsync();
      const res = await pending;

      expect(res.text).toBe("answer");
      expect(calls.length).toBeLessThanOrEqual(5);
    } finally {
      vi.useRealTimers();
    }
  });

  // Seen live 2026-12-07: Concentrate cut connections mid-answer for about 30
  // seconds across every routed model, surfacing as a bare TypeError from
  // undici with no status. Each one lost its ask.
  it("waits out a dropped connection instead of losing the ask", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      calls = [];
      let n = 0;
      currentFetch = async (url, init) => {
        calls.push({ url: String(url), body: JSON.parse((init as { body: string }).body) });
        if (n++ === 0) throw new TypeError("terminated");
        return new Response(JSON.stringify(responsesOk("answer")), {
          headers: { "content-type": "application/json" },
        });
      };
      const pending = runQuery({
        provider: "openai",
        model: "gpt-5.6-luna",
        apiKey: KEY,
        route: { router: "concentrate", baseUrl: null },
        prompt: "q",
        webSearch: true,
      });
      await vi.runAllTimersAsync();
      const res = await pending;

      expect(res.text).toBe("answer");
      expect(calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry a timeout", async () => {
    calls = [];
    currentFetch = async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse((init as { body: string }).body) });
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    };
    await runQuery({ provider: "openai", model: "gpt-4o", apiKey: KEY, prompt: "q", webSearch: true }).catch(
      () => {},
    );
    expect(calls).toHaveLength(1);
  });

  it("surfaces a 401 immediately as an invalid key", async () => {
    mockFetch({ status: 401, body: { error: { message: "bad key" } } });
    const err = await runQuery({
      provider: "openai",
      model: "gpt-4o",
      apiKey: KEY,
      prompt: "q",
      webSearch: true,
    }).catch((e) => e);

    expect(humanError(err)).toBe("Invalid API key.");
    expect(calls).toHaveLength(1);
  });
});

// --- Ungrounded path (chat completions) -------------------------------------

describe("openai runQuery without web search — chat completions", () => {
  it("sends max_completion_tokens, never max_tokens", async () => {
    // The gpt-5.6 family rejects max_tokens with a hard 400 ("Use
    // 'max_completion_tokens' instead"), so the old field made every
    // ungrounded 5.6 run fail. Probed accepted on gpt-4o/-mini and both 5.6
    // models, direct and through Concentrate.
    mockFetch({ body: chatOk("Paris") });
    const res = await runQuery({ provider: "openai", model: "gpt-5.6-sol", apiKey: KEY, prompt: "q", webSearch: false });

    expect(calls[0].url).toBe("https://api.openai.com/v1/chat/completions");
    expect(calls[0].body.model).toBe("gpt-5.6-sol");
    expect(calls[0].body.max_completion_tokens).toBeGreaterThan(0);
    expect(calls[0].body).not.toHaveProperty("max_tokens");
    expect(res.text).toBe("Paris");
    expect(res.tokens).toBe(21);
    expect(res.sources).toEqual([]);
  });
});

// Seen live 2026-12-31: a run on an own key with no credits left failed 69 of
// 69 asks, and its owner was told only "Rate limited by the provider."
describe("humanError for an OpenAI account out of credit", () => {
  const outOfCredit = (message: string) => ({
    status: 429,
    body: { error: { message, type: "insufficient_quota", param: null, code: "credit_balance_exhausted" } },
  });
  const OPENAI_MESSAGE =
    "You have no credits remaining. Add credits to continue using the API at https://platform.openai.com/settings/organization/billing/.";
  const errorFrom = async (webSearch: boolean) => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const pending = runQuery({ provider: "openai", model: "gpt-4o", apiKey: KEY, prompt: "q", webSearch }).catch(
        (e) => e,
      );
      await vi.runAllTimersAsync();
      return humanError(await pending);
    } finally {
      vi.useRealTimers();
    }
  };

  it.each([true, false])("names the billing problem (webSearch: %s)", async (webSearch) => {
    mockFetch(outOfCredit(OPENAI_MESSAGE));
    expect(await errorFrom(webSearch)).toMatch(/^This OpenAI account is out of credit/);
  });

  it("still calls an ordinary 429 a rate limit", async () => {
    mockFetch({ status: 429, body: { error: { message: "Rate limit reached", type: "requests" } } });
    expect(await errorFrom(true)).toBe("Rate limited by the provider.");
  });

  it("does not blame OpenAI for a router's own balance", async () => {
    mockFetch(outOfCredit("Your router balance is empty."));
    expect(await errorFrom(true)).toBe("Rate limited by the provider.");
  });
});

// Seen live 2026-12-23: a run on a small OpenRouter balance kept 3 of 22 answers.
// OpenRouter refuses what doesn't fit beside the requests already in flight and
// says to retry once they settle; each refusal was treated as final.
describe("OpenRouter in-flight budget 402", () => {
  const refusal = (limit_source: string, message: string) => ({
    status: 402,
    body: { error: { code: 402, message, metadata: { limit_source } } },
  });
  const HOLD = refusal(
    "openrouter_in_flight_budget",
    "This request would exceed your available credits given your current in-flight requests. Retry after in-flight requests settle, or add credits.",
  );
  const ask = (over: Partial<Parameters<typeof runQuery>[0]> = {}) =>
    runQuery({
      provider: "openai",
      model: "gpt-5.6-luna",
      apiKey: KEY,
      route: { router: "openrouter", baseUrl: null },
      prompt: "q",
      webSearch: false,
      ...over,
    });

  it("answers a whole 8-wide wave when the budget only fits three at once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    try {
      let inFlight = 0;
      let refused = 0;
      currentFetch = async () => {
        if (inFlight >= 3) {
          refused++;
          return new Response(JSON.stringify(HOLD.body), {
            status: 402,
            headers: { "content-type": "application/json", "retry-after": "1" },
          });
        }
        inFlight++;
        await new Promise((r) => setTimeout(r, 20_000));
        inFlight--;
        return new Response(JSON.stringify(chatOk("answer")), { headers: { "content-type": "application/json" } });
      };
      const pending = Promise.all(Array.from({ length: 8 }, () => ask({ deadlineMs: Date.now() + 600_000 })));
      await vi.runAllTimersAsync();

      expect((await pending).map((r) => r.text)).toEqual(Array(8).fill("answer"));
      expect(refused).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits as long as Retry-After asks", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    try {
      const at: number[] = [];
      currentFetch = async () => {
        at.push(Date.now());
        const held = at.length === 1;
        return new Response(JSON.stringify(held ? HOLD.body : chatOk("answer")), {
          status: held ? 402 : 200,
          headers: { "content-type": "application/json", ...(held ? { "retry-after": "12" } : {}) },
        });
      };
      const pending = ask();
      await vi.runAllTimersAsync();
      await pending;

      expect(at[1] - at[0]).toBeGreaterThanOrEqual(12_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers a Claude answer too, grounded or not", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      for (const webSearch of [true, false]) {
        mockFetch(HOLD, {
          body: { content: [{ type: "text", text: "answer" }], usage: { input_tokens: 1, output_tokens: 1 } },
        });
        const pending = ask({ provider: "anthropic", model: "claude-sonnet-4-5", webSearch });
        await vi.runAllTimersAsync();
        expect((await pending).text).toBe("answer");
        expect(calls).toHaveLength(2);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("still fails at once when the credit is really gone", async () => {
    for (const source of ["openrouter_credits", "openrouter_key_limit"]) {
      mockFetch(refusal(source, "Insufficient credits"));
      const err = await ask().catch((e) => e);
      expect(err.status).toBe(402);
      expect(calls).toHaveLength(1);
    }
  });

  it("fails inside a 60s route when a call has no deadline and the hold never clears", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    try {
      mockFetch(HOLD);
      const started = Date.now();
      const pending = ask().catch((e) => ({ status: e.status, tookMs: Date.now() - started }));
      await vi.runAllTimersAsync();
      const failed = (await pending) as { status: number; tookMs: number };
      expect(failed.status).toBe(402);
      expect(failed.tookMs).toBeLessThan(40_000);
      expect(calls.length).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up rather than sleep past the run's deadline", async () => {
    mockFetch(HOLD);
    const err = await ask({ deadlineMs: Date.now() + 5_000 }).catch((e) => e);
    expect(err.status).toBe(402);
    expect(calls).toHaveLength(1);
  });
});
