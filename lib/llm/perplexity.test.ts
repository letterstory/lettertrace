import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  runQuery,
  verifyKey,
  generateVariations,
  analyzeResponse,
  suggestCompetitors,
  humanError,
  stripReasoning,
  perplexitySources,
  perplexityAgentModel,
  perplexityAgentText,
  PerplexityAPIError,
} from "./index";
import { PROVIDERS } from "@/lib/models";

// ------------------------------------------------------------------
// Perplexity (Sonar) adapter. Mocked fetch throughout — the subject is the
// request we build and the responses we survive, not Perplexity's behaviour.
//
// Two things make this adapter different from the others and drive most of
// what's asserted here:
//   1. It always searches. There is no ungrounded mode to fall back to, so the
//      sources are part of every answer rather than an opt-in.
//   2. sonar-reasoning-pro streams its chain of thought inline, in <think>
//      tags, ahead of the answer. Stored unstripped, that text gets scanned for
//      brand mentions — and a model musing about a competitor would be counted
//      as a mention the answer never made.
// ------------------------------------------------------------------

const KEY = "pplx-test-key";
const API_URL = "https://api.perplexity.ai/v1/sonar";
const AGENT_URL = "https://api.perplexity.ai/v1/agent";

function ok(
  content: string,
  extra: {
    search_results?: { title?: string; url?: string; snippet?: string }[];
    citations?: string[];
    usage?: Record<string, number>;
    finish_reason?: string;
  } = {},
) {
  return {
    id: "x",
    model: "sonar-pro",
    choices: [
      { message: { role: "assistant", content }, finish_reason: extra.finish_reason ?? "stop" },
    ],
    ...(extra.search_results ? { search_results: extra.search_results } : {}),
    ...(extra.citations ? { citations: extra.citations } : {}),
    usage: extra.usage ?? { total_tokens: 42 },
  };
}

/** An Agent API response: the answer as a message item, the sources as a search_results item. */
function agent(
  content: string,
  extra: {
    search_results?: { title?: string; url?: string; snippet?: string }[];
    usage?: Record<string, number>;
  } = {},
) {
  return {
    id: "x",
    status: "completed",
    output: [
      ...(extra.search_results ? [{ type: "search_results", results: extra.search_results }] : []),
      {
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: content, annotations: [] }],
      },
    ],
    usage: extra.usage ?? { total_tokens: 42 },
  };
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
  } as unknown as Response;
}

let fetchMock: ReturnType<typeof vi.fn>;

/** Queue of responses; the last one repeats once exhausted. */
function mockFetch(...responses: Response[]) {
  let i = 0;
  fetchMock = vi.fn(async () => responses[Math.min(i++, responses.length - 1)]);
  vi.stubGlobal("fetch", fetchMock);
}

function sentBody(call = 0): Record<string, any> {
  return JSON.parse(fetchMock.mock.calls[call][1].body as string);
}

function sentHeaders(call = 0): Record<string, string> {
  return fetchMock.mock.calls[call][1].headers as Record<string, string>;
}

beforeEach(() => {
  vi.unstubAllEnvs();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// --- Request construction -------------------------------------------------

describe("perplexity runQuery — request shape", () => {
  // Sonar Chat Completions support ended 2026-09-27; its reformulated answers
  // stopped carrying sources, so monitored answers go to the Agent API.
  it("posts a monitored answer to the Agent API with a bearer key", async () => {
    mockFetch(jsonResponse(agent("hi")));
    await runQuery({ provider: "perplexity", model: "sonar-pro", apiKey: KEY, prompt: "q" });
    expect(fetchMock.mock.calls[0][0]).toBe(AGENT_URL);
    expect(sentHeaders().authorization).toBe(`Bearer ${KEY}`);
  });

  it("sends the prompt as the input, with the chosen model and web search", async () => {
    mockFetch(jsonResponse(agent("hi")));
    await runQuery({ provider: "perplexity", model: "sonar-pro", apiKey: KEY, prompt: "best cdn?" });
    const body = sentBody();
    expect(body.model).toBe("perplexity/sonar-pro");
    expect(body.input).toBe("best cdn?");
    expect(body.tools).toEqual([{ type: "web_search" }]);
  });

  // The decision this locks in: Perplexity is a search engine, so an ungrounded
  // Sonar answer doesn't correspond to anything a real user ever sees. The
  // project's web-search toggle deliberately does not reach it.
  it("always searches, even when the project has web search off", async () => {
    mockFetch(jsonResponse(agent("hi")));
    await runQuery({
      provider: "perplexity",
      model: "sonar-pro",
      apiKey: KEY,
      prompt: "q",
      webSearch: false,
    });
    expect(sentBody().disable_search).toBeUndefined();
    expect(sentBody().tools).toEqual([{ type: "web_search" }]);
  });

  // The mirror of the above: utility calls reason over text we supply. Letting
  // them search is pure cost, and a search result could contaminate a judgment
  // that is supposed to be about the text we passed in.
  it("disables search on utility calls", async () => {
    mockFetch(jsonResponse(ok('["a","b"]')));
    await generateVariations({
      provider: "perplexity",
      model: "sonar",
      apiKey: KEY,
      topicName: "cdn",
      count: 2,
    });
    expect(sentBody().disable_search).toBe(true);
  });

  // Measured: Perplexity 400s on anything below 16 with "max_tokens must be at
  // least 16". verifyKey's probe budget was copied from the Google adapter (8),
  // which made a perfectly valid key report as invalid — the failure mode this
  // whole codebase tries hardest to avoid.
  it("never requests fewer than the 16 tokens Perplexity requires", async () => {
    mockFetch(jsonResponse(ok("pong")));
    await verifyKey("perplexity", KEY);
    expect(sentBody().max_tokens).toBeGreaterThanOrEqual(16);
  });

  it("bounds each attempt with an abort signal so a call can't hang", async () => {
    mockFetch(jsonResponse(agent("hi")));
    await runQuery({ provider: "perplexity", model: "sonar", apiKey: KEY, prompt: "q" });
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });
});

// --- Reasoning-model chain of thought -------------------------------------

describe("chain-of-thought stripping", () => {
  it("removes a <think> block and keeps the answer", () => {
    expect(stripReasoning("<think>maybe Cloudflare?</think>\n\nFastly is best.")).toBe(
      "Fastly is best.",
    );
  });

  it("is case-insensitive and handles multiple blocks", () => {
    expect(stripReasoning("<THINK>a</THINK>X<think>b</think>Y")).toBe("XY");
  });

  it("leaves an ordinary answer untouched", () => {
    expect(stripReasoning("Cloudflare and Fastly.")).toBe("Cloudflare and Fastly.");
  });

  // The measurement bug this prevents: deliberation naming a brand the answer
  // never recommends would be stored as the response and counted as a mention.
  it("strips reasoning before the answer is returned from runQuery", async () => {
    mockFetch(jsonResponse(agent("<think>The user may mean Akamai.</think>Fastly leads.")));
    const res = await runQuery({
      provider: "perplexity",
      model: "sonar-reasoning-pro",
      apiKey: KEY,
      prompt: "q",
    });
    expect(res.text).toBe("Fastly leads.");
    expect(res.text).not.toMatch(/Akamai/);
  });
});

// --- Sources --------------------------------------------------------------

describe("perplexity sources", () => {
  it("prefers search_results, keeping title and snippet", () => {
    const sources = perplexitySources({
      search_results: [
        { title: "Best CDNs", url: "https://example.com/a", snippet: "..." },
        { title: "More", url: "https://www.Cloudflare.com/b", snippet: null as never },
      ],
    } as never);
    expect(sources).toHaveLength(2);
    expect(sources[0]).toMatchObject({ domain: "example.com", title: "Best CDNs" });
    // www. stripped and lowercased, so is_owned matching works on the domain.
    expect(sources[1].domain).toBe("cloudflare.com");
  });

  it("falls back to bare citations when search_results is absent", () => {
    const sources = perplexitySources({ citations: ["https://example.com/x"] } as never);
    expect(sources).toEqual([
      { url: "https://example.com/x", domain: "example.com", title: null, snippet: null },
    ]);
  });

  it("ignores citations when search_results already carried sources", () => {
    const sources = perplexitySources({
      search_results: [{ url: "https://a.com/1" }],
      citations: ["https://b.com/2"],
    } as never);
    expect(sources.map((s) => s.domain)).toEqual(["a.com"]);
  });

  it("drops unsafe and duplicate URLs", () => {
    const sources = perplexitySources({
      search_results: [
        { url: "javascript:alert(1)" },
        { url: "https://a.com/1" },
        { url: "https://a.com/1" },
        { url: "not a url" },
      ],
    } as never);
    expect(sources.map((s) => s.url)).toEqual(["https://a.com/1"]);
  });

  it("attaches sources to a monitored answer", async () => {
    mockFetch(
      jsonResponse(
        agent("Fastly and Cloudflare.", {
          search_results: [{ title: "t", url: "https://cloudflare.com/x", snippet: "s" }],
        }),
      ),
    );
    const res = await runQuery({ provider: "perplexity", model: "sonar-pro", apiKey: KEY, prompt: "q" });
    expect(res.sources).toHaveLength(1);
    expect(res.sources[0].domain).toBe("cloudflare.com");
  });
});

// --- Token accounting -----------------------------------------------------

describe("perplexity token accounting", () => {
  it("uses total_tokens when present", async () => {
    mockFetch(jsonResponse(agent("hi", { usage: { total_tokens: 123 } })));
    const res = await runQuery({ provider: "perplexity", model: "sonar", apiKey: KEY, prompt: "q" });
    expect(res.tokens).toBe(123);
  });

  it("adds input and output tokens when the Agent API gives no total", async () => {
    mockFetch(jsonResponse(agent("hi", { usage: { input_tokens: 10, output_tokens: 20 } })));
    const res = await runQuery({ provider: "perplexity", model: "sonar", apiKey: KEY, prompt: "q" });
    expect(res.tokens).toBe(30);
  });

  // citation_tokens and reasoning_tokens are billed but are NOT part of
  // completion_tokens, so a fallback that omits them under-meters the trial.
  it("adds citation and reasoning tokens on /v1/sonar", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockFetch(
      jsonResponse({ error: { message: "unknown model" } }, 400),
      jsonResponse(
        ok("hi", {
          search_results: [{ url: "https://a.com/1" }],
          usage: { prompt_tokens: 10, completion_tokens: 20, citation_tokens: 30, reasoning_tokens: 40 },
        }),
      ),
    );
    const res = await runQuery({ provider: "perplexity", model: "sonar", apiKey: KEY, prompt: "q" });
    expect(res.tokens).toBe(100);
    warn.mockRestore();
  });
});

// --- The move to the Agent API --------------------------------------------

describe("perplexity Agent API", () => {
  it("reads the sources from the search_results output item", async () => {
    mockFetch(
      jsonResponse(
        agent("Fastly and Cloudflare [1].", {
          search_results: [{ title: "t", url: "https://www.cloudflare.com/x", snippet: "s" }],
        }),
      ),
    );
    const res = await runQuery({ provider: "perplexity", model: "sonar", apiKey: KEY, prompt: "q" });
    expect(res.text).toBe("Fastly and Cloudflare [1].");
    expect(res.sources.map((s) => s.domain)).toEqual(["cloudflare.com"]);
  });

  it("falls back to /v1/sonar when the Agent API refuses the model, keeping the answer and its sources", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockFetch(
      jsonResponse({ error: { message: "unknown model" } }, 400),
      jsonResponse(ok("Fastly.", { search_results: [{ url: "https://fastly.com/a" }] })),
    );
    const res = await runQuery({ provider: "perplexity", model: "sonar-deep", apiKey: KEY, prompt: "q" });
    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual([AGENT_URL, API_URL]);
    expect(res.text).toBe("Fastly.");
    expect(res.sources.map((s) => s.domain)).toEqual(["fastly.com"]);
    warn.mockRestore();
  });

  it("does not start the fallback once the run's deadline has passed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const realNow = Date.now;
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        calls++;
        // The refusal lands after the deadline.
        Date.now = () => realNow() + 10_000;
        return jsonResponse({ error: { message: "unknown model" } }, 400);
      }),
    );
    try {
      await expect(
        runQuery({ provider: "perplexity", model: "sonar", apiKey: KEY, prompt: "q", deadlineMs: realNow() + 5_000 }),
      ).rejects.toThrow();
      expect(calls).toBe(1);
    } finally {
      Date.now = realNow;
      warn.mockRestore();
    }
  });

  it("does not fall back on a bad key", async () => {
    mockFetch(jsonResponse({ error: { message: "bad key" } }, 401));
    await expect(
      runQuery({ provider: "perplexity", model: "sonar", apiKey: KEY, prompt: "q" }),
    ).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("says so in the logs when a grounded answer has no sources", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockFetch(jsonResponse(agent("An answer [1].")));
    await runQuery({ provider: "perplexity", model: "sonar", apiKey: KEY, prompt: "q" });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/no sources/));
    warn.mockRestore();
  });

  it("maps Sonar model names and reads the answer from output_text or message items", () => {
    expect(perplexityAgentModel("sonar")).toBe("perplexity/sonar");
    expect(perplexityAgentModel("perplexity/sonar-pro")).toBe("perplexity/sonar-pro");
    expect(perplexityAgentText({ output_text: "whole" } as never)).toBe("whole");
    expect(perplexityAgentText(agent("from items") as never)).toBe("from items");
  });
});

// --- 200-but-unusable -----------------------------------------------------

describe("perplexity 200-but-unusable responses", () => {
  // Every one of these is silent: the call succeeds, the stored response is
  // empty, and the run reports "brand not mentioned" for a question that was
  // never answered. Failing the call lets the engine record the real reason.
  it("fails a 200 with no output", async () => {
    mockFetch(jsonResponse({ id: "x", usage: { total_tokens: 9 } }));
    await expect(
      runQuery({ provider: "perplexity", model: "sonar", apiKey: KEY, prompt: "q" }),
    ).rejects.toThrow(/no answer/i);
  });

  it("fails a 200 whose answer is empty", async () => {
    mockFetch(jsonResponse(agent("   ")));
    await expect(
      runQuery({ provider: "perplexity", model: "sonar", apiKey: KEY, prompt: "q" }),
    ).rejects.toThrow(/empty answer/i);
  });

  it("fails when a reasoning model spent the whole budget thinking", async () => {
    mockFetch(jsonResponse(agent("<think>still deliberating…</think>")));
    await expect(
      runQuery({ provider: "perplexity", model: "sonar-reasoning-pro", apiKey: KEY, prompt: "q" }),
    ).rejects.toThrow(/empty answer/i);
  });

  it("does not retry an unusable 200 — the tokens are already spent", async () => {
    mockFetch(jsonResponse(agent("")));
    await expect(
      runQuery({ provider: "perplexity", model: "sonar", apiKey: KEY, prompt: "q" }),
    ).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

// --- HTTP errors and retries ---------------------------------------------

describe("perplexity HTTP errors", () => {
  it("surfaces a bad key immediately, without retrying", async () => {
    mockFetch(jsonResponse({ error: { message: "Unauthorized" } }, 401));
    await expect(
      runQuery({ provider: "perplexity", model: "sonar", apiKey: KEY, prompt: "q" }),
    ).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("recovers when a transient 503 is followed by a success", async () => {
    vi.useFakeTimers();
    mockFetch(jsonResponse({ error: { message: "busy" } }, 503), jsonResponse(agent("hi")));
    const p = runQuery({ provider: "perplexity", model: "sonar", apiKey: KEY, prompt: "q" });
    await vi.runAllTimersAsync();
    await expect(p).resolves.toMatchObject({ text: "hi" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // Same lesson as the Gemini 429: a rate-limit window doesn't care about our
  // exponential backoff, so retrying inside it burns every attempt in seconds.
  it("waits as long as Retry-After asks, not the exponential backoff", async () => {
    vi.useFakeTimers();
    mockFetch(
      jsonResponse({ error: { message: "slow down" } }, 429, { "retry-after": "12" }),
      jsonResponse(agent("hi")),
    );
    const p = runQuery({ provider: "perplexity", model: "sonar", apiKey: KEY, prompt: "q" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(1); // the 400ms backoff would have fired by now
    await vi.advanceTimersByTimeAsync(11_000);
    await expect(p).resolves.toMatchObject({ text: "hi" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // Perplexity's limit is per minute, so this is the Retry-After a busy run
  // gets. The old 45s cap refused it and the answer was lost.
  it("waits out a per-minute rate-limit window", async () => {
    vi.useFakeTimers();
    mockFetch(
      jsonResponse({ error: { message: "Request rate limit exceeded" } }, 429, { "retry-after": "60" }),
      jsonResponse(agent("hi")),
    );
    const p = runQuery({ provider: "perplexity", model: "sonar", apiKey: KEY, prompt: "q" });
    await vi.advanceTimersByTimeAsync(50_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(11_000);
    await expect(p).resolves.toMatchObject({ text: "hi" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("gives up rather than blocking on a window it can't wait out", async () => {
    vi.useFakeTimers();
    mockFetch(jsonResponse({ error: { message: "daily cap" } }, 429, { "retry-after": "3600" }));
    const p = runQuery({ provider: "perplexity", model: "sonar", apiKey: KEY, prompt: "q" });
    const rejected = expect(p).rejects.toThrow(/daily cap/);
    await vi.runAllTimersAsync();
    await rejected;
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("accepts an HTTP-date Retry-After", async () => {
    vi.useFakeTimers();
    const when = new Date(Date.now() + 10_000).toUTCString();
    mockFetch(jsonResponse({ error: { message: "wait" } }, 429, { "retry-after": when }), jsonResponse(agent("hi")));
    const p = runQuery({ provider: "perplexity", model: "sonar", apiKey: KEY, prompt: "q" });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(9_000);
    await expect(p).resolves.toMatchObject({ text: "hi" });
  });

  it("retries a dropped connection", async () => {
    vi.useFakeTimers();
    let calls = 0;
    fetchMock = vi.fn(async () => {
      if (++calls === 1) throw new TypeError("fetch failed");
      return jsonResponse(agent("hi"));
    });
    vi.stubGlobal("fetch", fetchMock);
    const p = runQuery({ provider: "perplexity", model: "sonar", apiKey: KEY, prompt: "q" });
    await vi.runAllTimersAsync();
    await expect(p).resolves.toMatchObject({ text: "hi" });
    expect(calls).toBe(2);
  });
});

// --- verifyKey ------------------------------------------------------------

describe('verifyKey("perplexity")', () => {
  it("probes with a model the catalog actually offers", async () => {
    mockFetch(jsonResponse(ok("pong")));
    const res = await verifyKey("perplexity", KEY);
    expect(res.ok).toBe(true);
    expect(PROVIDERS.perplexity.models.map((m) => m.id)).toContain(sentBody().model);
  });

  it("does not search while verifying — a probe should cost nothing extra", async () => {
    mockFetch(jsonResponse(ok("pong")));
    await verifyKey("perplexity", KEY);
    expect(sentBody().disable_search).toBe(true);
  });

  it("reports a bad key as an invalid key, not a raw provider string", async () => {
    mockFetch(jsonResponse({ error: { message: "invalid api key provided" } }, 401));
    await expect(verifyKey("perplexity", "pplx-nope")).resolves.toEqual({
      ok: false,
      error: "Invalid API key.",
    });
  });
});

// --- utility calls --------------------------------------------------------

describe("perplexity JSON utility calls", () => {
  it("parses variations out of a fenced JSON reply", async () => {
    mockFetch(jsonResponse(ok('```json\n["a","b","c"]\n```')));
    const res = await generateVariations({
      provider: "perplexity",
      model: "sonar",
      apiKey: KEY,
      topicName: "cdn",
      count: 3,
    });
    // Bare strings are the pre-ladder shape; they parse as untagged questions.
    expect(res.variations).toEqual([
      { text: "a", specificity: null },
      { text: "b", specificity: null },
      { text: "c", specificity: null },
    ]);
  });

  it("classifies sentiment and attributes rows to the right entity", async () => {
    mockFetch(
      jsonResponse(
        ok(
          '{"results":[{"key":"brand","sentiment":"positive","recommended":true},{"key":"c1","sentiment":"negative","recommended":false}]}',
        ),
      ),
    );
    const res = await analyzeResponse({
      provider: "perplexity",
      model: "sonar",
      apiKey: KEY,
      question: "q",
      responseText: "a",
      entities: [
        { key: "brand", name: "Cloudflare" },
        { key: "c1", name: "Akamai" },
      ],
    });
    expect(res.results).toEqual([
      { key: "brand", sentiment: "positive", recommended: true },
      { key: "c1", sentiment: "negative", recommended: false },
    ]);
  });

  // Enrichment must never fail a run: a broken classification degrades to
  // neutral rather than throwing away an answer we already paid for.
  it("degrades to neutral rather than failing the run", async () => {
    mockFetch(jsonResponse({ error: { message: "boom" } }, 401));
    const res = await analyzeResponse({
      provider: "perplexity",
      model: "sonar",
      apiKey: KEY,
      question: "q",
      responseText: "a",
      entities: [{ key: "brand", name: "Cloudflare" }],
    });
    expect(res.results).toEqual([{ key: "brand", sentiment: "neutral", recommended: false }]);
  });

  it("suggests competitors", async () => {
    mockFetch(jsonResponse(ok('{"competitors":[{"name":"Fastly","domain":"https://Fastly.com/x"}]}')));
    const res = await suggestCompetitors({
      provider: "perplexity",
      model: "sonar",
      apiKey: KEY,
      brandName: "Cloudflare",
      topics: ["CDN"],
      existing: [],
      count: 1,
    });
    // domain is normalised: scheme stripped, lowercased, path dropped.
    expect(res.suggestions[0]).toMatchObject({ name: "Fastly", domain: "fastly.com" });
  });
});

// --- humanError -----------------------------------------------------------

describe("humanError for perplexity", () => {
  it("maps auth failures to an invalid key", () => {
    expect(humanError(new PerplexityAPIError(401, "nope"))).toBe("Invalid API key.");
    expect(humanError(new PerplexityAPIError(403, "nope"))).toBe("Invalid API key.");
  });

  it("names credit exhaustion distinctly from a rate limit", () => {
    expect(humanError(new PerplexityAPIError(402, "no funds"))).toMatch(/out of credit/i);
  });

  // "Rate limited" reads as "we went too fast" and invites a pointless retry;
  // on Perplexity a 429 is usually the key's usage tier.
  it("explains a 429 as a tier problem and includes the advised wait", () => {
    const msg = humanError(new PerplexityAPIError(429, "slow down", 38));
    expect(msg).toMatch(/rate limit/i);
    expect(msg).toMatch(/usage tier/i);
    expect(msg).toMatch(/wait 38s/);
  });

  it("maps server errors to a retryable message", () => {
    expect(humanError(new PerplexityAPIError(503, "boom"))).toBe(
      "The AI provider had a temporary error. Please try again.",
    );
  });
});
