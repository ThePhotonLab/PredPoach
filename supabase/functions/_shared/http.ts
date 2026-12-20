// CORS and JSON responses shared by the Edge Functions.
//
// The case desk calls these from the browser, so they need CORS. Only
// origins listed in the ALLOWED_ORIGINS secret (comma-separated) get
// through; the local web app is allowed by default.

const ALLOWED = (Deno.env.get("ALLOWED_ORIGINS") ?? "http://localhost:3000")
  .split(",").map((o) => o.trim()).filter(Boolean);

export interface Http {
  cors: Record<string, string>;
  json: (status: number, body: unknown) => Response;
  preflight: () => Response;
}

/** Per request, so concurrent requests never share headers. */
export function http(req: Request): Http {
  const origin = req.headers.get("Origin") ?? "";
  const allowed = ALLOWED.includes(origin);
  const cors: Record<string, string> = allowed
    ? {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Vary": "Origin",
    }
    : {};
  return {
    cors,
    json: (status, body) =>
      new Response(JSON.stringify(body), { status, headers: { ...cors, "content-type": "application/json" } }),
    preflight: () => new Response(null, { status: allowed ? 204 : 403, headers: cors }),
  };
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Postgres bytea arrives over PostgREST as "\x0123…". */
export const byteaHex = (v: string) => v.replace(/^\\x/, "");
