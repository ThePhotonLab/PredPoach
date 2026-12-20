// ingest-evidence: the only way a chat export enters the system.
//
// POST multipart/form-data, with the operator's session token as Bearer auth.
//   file          the export (.json from Telegram Desktop, .txt from WhatsApp "Without media")
//   case_id       uuid
//   kind          telegram_json | whatsapp_txt
//   decoy_sender  which participant is the decoy, exactly as the export names them
//   date_order    MDY | DMY             (WhatsApp only: the phone's date format)
//   time_zone     e.g. America/Chicago  (WhatsApp only: the phone's time zone)
//   preview       "true" to parse and return participants without storing anything
//
// Order matters: hash the bytes first, refuse media, parse, then store and
// register. The hash is computed here, on the server, from the bytes received,
// so nobody can register a hash that doesn't match the stored file.

import { createClient } from "npm:@supabase/supabase-js@2";
import {
  decodeText, ExportError, parseTelegramJson, parseWhatsAppTxt, rejectReason,
  type DateOrder, type ParseResult,
} from "../_shared/parsers.ts";

const MAX_BYTES = 25 * 1024 * 1024;
const BUCKET = "evidence-raw";

// The case desk calls this from the browser, so it needs CORS. Only origins
// listed in ALLOWED_ORIGINS (comma-separated) get through; the local web app
// is allowed by default.
const ALLOWED = (Deno.env.get("ALLOWED_ORIGINS") ?? "http://localhost:3000")
  .split(",").map((o) => o.trim()).filter(Boolean);

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

Deno.serve(async (req) => {
  const origin = req.headers.get("Origin") ?? "";
  const cors: Record<string, string> = ALLOWED.includes(origin)
    ? {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Vary": "Origin",
    }
    : {};
  // per request, so concurrent requests never share CORS headers
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { ...cors, "content-type": "application/json" } });
  if (req.method === "OPTIONS") return new Response(null, { status: origin && cors["Access-Control-Allow-Origin"] ? 204 : 403, headers: cors });
  if (req.method !== "POST") return json(405, { error: "POST only" });

  const url = Deno.env.get("SUPABASE_URL")!;
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const authHeader = req.headers.get("Authorization") ?? "";

  // Who is uploading? Verified against Supabase Auth, not taken from the form.
  const asUser = createClient(url, anonKey, { global: { headers: { Authorization: authHeader } } });
  const { data: userData, error: userErr } = await asUser.auth.getUser();
  if (userErr || !userData.user) return json(401, { error: "sign in required" });
  const userId = userData.user.id;

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return json(400, { error: "expected multipart/form-data" });
  }
  const file = form.get("file");
  const caseId = String(form.get("case_id") ?? "");
  const kind = String(form.get("kind") ?? "");
  const decoySender = String(form.get("decoy_sender") ?? "");
  const preview = form.get("preview") === "true";
  if (!(file instanceof File)) return json(400, { error: "file is required" });
  if (kind !== "telegram_json" && kind !== "whatsapp_txt") return json(400, { error: "unknown kind" });
  if (file.size > MAX_BYTES) return json(413, { error: "file is larger than 25 MB" });

  // The case must be visible to this user under RLS (wrong org = not found).
  const { data: theCase } = await asUser.from("cases").select("id, org_id, status").eq("id", caseId).maybeSingle();
  if (!theCase) return json(404, { error: "case not found" });

  const bytes = new Uint8Array(await file.arrayBuffer());
  const sha256 = await sha256Hex(bytes);
  const refused = rejectReason(bytes);
  if (refused) return json(415, { error: refused, sha256 });

  let parsed: ParseResult;
  try {
    const text = decodeText(bytes);
    if (kind === "telegram_json") {
      // Preview doesn't need the decoy yet: it's how the operator picks one.
      parsed = parseTelegramJson(text, decoySender, !preview);
    } else {
      const order = String(form.get("date_order") ?? "") as DateOrder;
      if (order !== "MDY" && order !== "DMY") return json(400, { error: "date_order must be MDY or DMY" });
      parsed = parseWhatsAppTxt(text, decoySender, order, String(form.get("time_zone") ?? ""), !preview);
    }
  } catch (e) {
    if (e instanceof ExportError) {
      return json(422, { error: e.message, sha256 });
    }
    throw e;
  }

  if (preview) {
    return json(200, {
      preview: true, sha256, participants: parsed.participants,
      messages: parsed.messages.length, media_refs: parsed.mediaRefs,
      first: parsed.messages.slice(0, 5),
    });
  }

  // Store write-once. upsert:false means an existing path is never overwritten.
  const admin = createClient(url, serviceKey, { auth: { persistSession: false } });
  const ext = kind === "telegram_json" ? "json" : "txt";
  const path = `${theCase.org_id}/${theCase.id}/${sha256}.${ext}`;
  const up = await admin.storage.from(BUCKET).upload(path, bytes, {
    contentType: kind === "telegram_json" ? "application/json" : "text/plain",
    upsert: false,
  });
  if (up.error) {
    const dup = /exists|duplicate/i.test(up.error.message);
    return json(dup ? 409 : 500, { error: dup ? "this exact file is already in this case" : "storage failed", sha256 });
  }

  const { data: fileId, error: regErr } = await admin.rpc("register_evidence", {
    p_actor: userId,
    p_case: theCase.id,
    p_kind: kind,
    p_storage_path: path,
    p_original_name: file.name.slice(0, 255),
    p_size: bytes.length,
    p_sha256_hex: sha256,
    p_decoy_sender: decoySender,
    p_media_refs: parsed.mediaRefs,
    p_messages: parsed.messages,
  });
  if (regErr) {
    // Not registered, so not evidence yet: remove the orphan upload.
    await admin.storage.from(BUCKET).remove([path]);
    return json(403, { error: regErr.message, sha256 });
  }

  return json(201, {
    file_id: fileId, sha256, messages: parsed.messages.length,
    media_refs: parsed.mediaRefs, participants: parsed.participants,
  });
});
