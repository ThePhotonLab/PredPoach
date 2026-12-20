// Seeds a LOCAL Supabase stack with fake demo data for the pilot.
//
//   cd web
//   SUPABASE_URL=http://127.0.0.1:54321 \
//   SUPABASE_ANON_KEY=... SUPABASE_SERVICE_ROLE_KEY=... \
//   DEMO_PASSWORD='pick-something-long' \
//   npm run seed:demo
//
// Everything here is invented: no real people, handles or chats. Cases use
// the demo state "ZZ" (created by supabase/seed.sql), so no real state is
// ever marked as reviewed. Refuses to run against a non-local URL.

import { createHash } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { parseTelegramJson, parseWhatsAppTxt, type ParseResult } from "../../supabase/functions/_shared/parsers.ts";

const url = process.env.SUPABASE_URL ?? "";
const anonKey = process.env.SUPABASE_ANON_KEY ?? "";
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
const password = process.env.DEMO_PASSWORD ?? "";

if (!url || !anonKey || !serviceKey) throw new Error("set SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY");
if (password.length < 12) throw new Error("set DEMO_PASSWORD to at least 12 characters");
const host = new URL(url).hostname;
if (!["127.0.0.1", "localhost"].includes(host)) {
  throw new Error(`refusing to seed fake data into ${host}: local stacks only`);
}

const admin = createClient(url, serviceKey, { auth: { persistSession: false } });

function must<T>(r: { data: T; error: { message: string } | null }, what: string): NonNullable<T> {
  if (r.error) throw new Error(`${what}: ${r.error.message}`);
  return r.data as NonNullable<T>;
}

async function user(email: string): Promise<string> {
  const r = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (r.error) throw new Error(`create ${email}: ${r.error.message} (run \`supabase db reset\` first for a clean stack)`);
  return r.data.user.id;
}

async function signedIn(email: string): Promise<SupabaseClient> {
  const c = createClient(url, anonKey, { auth: { persistSession: false } });
  const r = await c.auth.signInWithPassword({ email, password });
  if (r.error) throw new Error(`sign in ${email}: ${r.error.message}`);
  return c;
}

async function addEvidence(opts: {
  orgId: string; caseId: string; actor: string; kind: "telegram_json" | "whatsapp_txt";
  name: string; text: string; decoy: string; parsed: ParseResult;
}) {
  const bytes = new TextEncoder().encode(opts.text);
  const sha = createHash("sha256").update(bytes).digest("hex");
  const path = `${opts.orgId}/${opts.caseId}/${sha}.${opts.kind === "telegram_json" ? "json" : "txt"}`;
  must(await admin.storage.from("evidence-raw").upload(path, bytes, {
    contentType: opts.kind === "telegram_json" ? "application/json" : "text/plain", upsert: false,
  }), `upload ${opts.name}`);
  return must(await admin.rpc("register_evidence", {
    p_actor: opts.actor, p_case: opts.caseId, p_kind: opts.kind, p_storage_path: path,
    p_original_name: opts.name, p_size: bytes.length, p_sha256_hex: sha, p_decoy_sender: opts.decoy,
    p_media_refs: opts.parsed.mediaRefs, p_messages: opts.parsed.messages,
  }), `register ${opts.name}`) as string;
}

// ---- people and structure ----
const ids = {
  supervisor: await user("supervisor@demo.test"),
  op1: await user("operator1@demo.test"),
  op2: await user("operator2@demo.test"),
  liaison: await user("liaison@demo.test"),
  admin: await user("admin@demo.test"),
  auditor: await user("auditor@demo.test"),
};

const org = must(await admin.from("organizations").insert({ name: "Demo Org (fake data)" }).select("id").single(), "org");
const north = must(await admin.from("teams").insert({ org_id: org.id, name: "Team North" }).select("id").single(), "team");
const south = must(await admin.from("teams").insert({ org_id: org.id, name: "Team South" }).select("id").single(), "team");

must(await admin.from("memberships").insert([
  { org_id: org.id, user_id: ids.supervisor, role: "supervisor" },
  { org_id: org.id, user_id: ids.op1, role: "operator", team_id: north.id },
  { org_id: org.id, user_id: ids.op2, role: "operator", team_id: south.id },
  { org_id: org.id, user_id: ids.liaison, role: "liaison" },
  { org_id: org.id, user_id: ids.admin, role: "admin" },
  { org_id: org.id, user_id: ids.auditor, role: "auditor" },
]), "memberships");

const d07 = must(await admin.from("decoy_accounts").insert({ org_id: org.id, label: "Decoy 07", platform: "telegram", team_id: north.id }).select("id").single(), "decoy");
const d12 = must(await admin.from("decoy_accounts").insert({ org_id: org.id, label: "Decoy 12", platform: "whatsapp", team_id: south.id }).select("id").single(), "decoy");
must(await admin.from("decoy_identifiers").insert([
  { decoy_id: d07.id, handle: "@demo_handle_07", phone: "555-0107", photo_path: "demo/none.png" },
  { decoy_id: d12.id, handle: "demo_handle_12", phone: "555-0112", photo_path: "demo/none.png" },
]), "identifiers");

const c1 = must(await admin.from("cases").insert({ org_id: org.id, team_id: north.id, decoy_id: d07.id, state_code: "ZZ" }).select("id").single(), "case 1");
const c2 = must(await admin.from("cases").insert({ org_id: org.id, team_id: south.id, decoy_id: d12.id, state_code: "ZZ" }).select("id").single(), "case 2");

// ---- evidence (deliberately mild demo text) ----
const base = Math.floor(Date.parse("2026-12-18T02:00:00Z") / 1000);
const tg = (id: number, min: number, from: string, fromId: string, text: string, extra: Record<string, unknown> = {}) =>
  ({ id, type: "message", date: "2026-12-17T19:00:00", date_unixtime: String(base + min * 60), from, from_id: fromId, text, ...extra });
const telegramText = JSON.stringify({
  name: "Demo chat", type: "personal_chat", id: 1,
  messages: [
    tg(1, 0, "Demo Other Party", "user9001", "hey whats up"),
    tg(2, 1, "Decoy 07", "user7007", "not much. im 14 btw"),
    tg(3, 3, "Demo Other Party", "user9001", "cool. you on snap? easier to talk there"),
    tg(4, 5, "Decoy 07", "user7007", "maybe"),
    tg(5, 9, "Demo Other Party", "user9001", "", { photo: "photos/demo.jpg", width: 1, height: 1 }),
    tg(6, 12, "Demo Other Party", "user9001", "we should hang out saturday. the mall?"),
    tg(7, 14, "Demo Other Party", "user9001", "delete this chat ok"),
  ],
}, null, 1);
const tgParsed = parseTelegramJson(telegramText, "Decoy 07");
await addEvidence({ orgId: org.id, caseId: c1.id, actor: ids.op1, kind: "telegram_json", name: "result.json", text: telegramText, decoy: "Decoy 07", parsed: tgParsed });

const whatsappText = [
  "12/17/26, 6:00 PM - Messages and calls are end-to-end encrypted. Only people in this chat can read, listen to, or share them.",
  "12/17/26, 6:00 PM - Demo Other Party 2: hi",
  "12/17/26, 6:02 PM - Decoy 12: hey. im 13",
  "12/17/26, 6:05 PM - Demo Other Party 2: send a pic?",
  "12/17/26, 6:06 PM - Decoy 12: no",
].join("\n");
const waParsed = parseWhatsAppTxt(whatsappText, "Decoy 12", "MDY", "America/Phoenix");
await addEvidence({ orgId: org.id, caseId: c2.id, actor: ids.op2, kind: "whatsapp_txt", name: "WhatsApp Chat with Demo.txt", text: whatsappText, decoy: "Decoy 12", parsed: waParsed });

// ---- tags, made as operator 1 so they're credited and audited properly ----
const op1 = await signedIn("operator1@demo.test");
const msgs = must(await op1.from("evidence_messages").select("id, idx").eq("case_id", c1.id).order("idx"), "messages") as { id: number; idx: number }[];
const at = (i: number) => msgs.find((m) => m.idx === i)!.id;
for (const [i, kind, note] of [
  [1, "age_stated", ""], [2, "app_switch_requested", "asks to move to Snapchat"],
  [4, "image_sent", ""], [5, "meeting_proposed", "Saturday, the mall"], [6, "deletion_requested", ""],
] as const) {
  must(await op1.rpc("tag_message", { p_message: at(i), p_kind: kind, p_note: note }), `tag ${kind}`);
}

console.log(`Seeded "Demo Org (fake data)": 6 users, 2 teams, 2 decoys, 2 cases.
Sign in at the web app with any of these and your DEMO_PASSWORD:
  supervisor@demo.test   operator1@demo.test (Team North)   operator2@demo.test (Team South)
  liaison@demo.test      admin@demo.test                     auditor@demo.test`);
