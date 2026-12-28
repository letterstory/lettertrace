import { getUsageStats } from "@/lib/usage-stats";

// Served from a route (not public/) so the usage section, read from Letterprove's
// data at request time, stays current. Without the data the section is omitted.
export const revalidate = 300;

const BASE = `# Lettertrace

> Lettertrace is open-source (MIT), bring-your-own-key monitoring for how your brand shows up in AI assistant answers. You describe your brand and a few topics; Lettertrace generates realistic prompts people ask ChatGPT, Claude, Gemini, Google AI Overviews and Perplexity, runs them with your own API keys, detects when your brand and competitors are mentioned, captures the sources the models cite, and charts visibility, sentiment and share of voice over time. Use the hosted app at lettertrace.com or self-host it.

## Key pages

- [Home](https://lettertrace.com/): What Lettertrace does, how a run works, and its features
- [Blog](https://lettertrace.com/blog): Articles on AI search visibility and answer engine optimization
- [Answers](https://lettertrace.com/answers): Short answers on setup, cost and integrations
- [Sign in](https://lettertrace.com/login): Create an account or sign in to the dashboard
- [Source code on GitHub](https://github.com/letterstory/lettertrace): Self-hosting guide, docs and MIT-licensed code
- [Privacy policy](https://lettertrace.com/privacy)
- [Terms of service](https://lettertrace.com/terms)

## Use Lettertrace programmatically

All three need a Lettertrace account. An anonymous request is refused.

- REST API, \`https://lettertrace.com/api/v1\`: organizations (\`/projects\`), prompts, competitors, runs and reports. Send \`Authorization: Bearer lt_live_...\`; create the key in Settings, under API & MCP access.
- MCP server, \`https://lettertrace.com/api/mcp/mcp\` (Streamable HTTP, same bearer key). Tools: \`list_projects\`, \`list_runs\`, \`get_share_of_voice_report\`, \`trigger_run\`, \`list_activity\`.
- [Command-line client](https://www.npmjs.com/package/lettertrace): \`npx lettertrace help\`. Signs in through the browser; needs Node.js 20 or newer.
- [API and MCP documentation](https://github.com/letterstory/lettertrace#programmatic-access-rest-api--mcp)
`;

export async function GET() {
  const usage = await getUsageStats();
  const body = usage ? `${BASE.trimEnd()}\n\n${usage.llms.trim()}\n` : BASE;
  return new Response(body, {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}
