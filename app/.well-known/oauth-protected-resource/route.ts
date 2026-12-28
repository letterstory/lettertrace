import { NextResponse } from "next/server";
import { KNOWN_SCOPES, siteBase } from "@/lib/oauth";

export const dynamic = "force-dynamic";

// RFC 9728 Protected Resource Metadata for the MCP server. Its 401 points
// clients here to find the authorization server.
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
};

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS });
}

export function GET(request: Request) {
  const base = siteBase(request);
  return NextResponse.json(
    {
      // Must end in /api/mcp: resolveAudience() binds tokens to MCP by it.
      resource: `${base}/api/mcp`,
      authorization_servers: [base],
      scopes_supported: [...KNOWN_SCOPES],
      bearer_methods_supported: ["header"],
    },
    { headers: { ...CORS, "cache-control": "public, max-age=600" } },
  );
}
