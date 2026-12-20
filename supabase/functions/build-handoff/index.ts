// build-handoff: the only way a case becomes 'handed_off'.
//
// POST JSON, with the supervisor's session token as Bearer auth.
//   { "case_id": uuid, "agency_name": text, "delivery_method": "email"|"axon"|"paper"|"usb" }
//     -> builds the packet, records the handoff, returns a 10-minute download link
//   { "action": "download", "handoff_id": uuid }
//     -> a fresh 10-minute link to an existing packet (supervisor, liaison, auditor)
//
// Before building, every stored export is downloaded and re-hashed. If any
// file is missing or its SHA-256 differs from the one recorded at upload,
// the build is refused and the refusal is audited. This is what catches a
// file swapped or deleted in storage, which the database alone can't see.

import { createClient } from "npm:@supabase/supabase-js@2";
import { buildPacket, type PacketFact, type PacketFile, type PacketMessage } from "../_shared/packet.ts";
import { byteaHex, http, sha256Hex } from "../_shared/http.ts";

const EVIDENCE = "evidence-raw";
const PACKETS = "handoff-packets";
const LINK_SECONDS = 600;
const METHODS = ["email", "axon", "paper", "usb"];

Deno.serve(async (req) => {
  const { json, preflight } = http(req);
  if (req.method === "OPTIONS") return preflight();
  if (req.method !== "POST") return json(405, { error: "POST only" });

  const url = Deno.env.get("SUPABASE_URL")!;
  const asUser = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
  });
  const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

  const { data: userData } = await asUser.auth.getUser();
  if (!userData.user) return json(401, { error: "sign in required" });
  const user = userData.user;

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: "expected JSON" });
  }

  // ---- download an existing packet ----
  if (body.action === "download") {
    // RLS: only supervisors, the liaison and auditors see handoff rows (and only at aal2).
    const { data: h } = await asUser.from("handoffs").select("id, org_id, packet_path, packet_sha256")
      .eq("id", String(body.handoff_id ?? "")).maybeSingle();
    if (!h) return json(404, { error: "handoff not found" });
    const { error: logErr } = await asUser.rpc("log_event", {
      p_org: h.org_id, p_action: "handoff.download", p_table: "handoffs", p_target: h.id,
    });
    if (logErr) return json(403, { error: logErr.message });
    const link = await admin.storage.from(PACKETS).createSignedUrl(h.packet_path, LINK_SECONDS, { download: true });
    if (link.error) return json(500, { error: "could not create download link" });
    return json(200, { url: link.data.signedUrl, sha256: byteaHex(h.packet_sha256), expires_in: LINK_SECONDS });
  }

  // ---- build a new packet ----
  const caseId = String(body.case_id ?? "");
  const agency = String(body.agency_name ?? "").trim();
  const method = String(body.delivery_method ?? "");
  if (agency.length < 2) return json(400, { error: "agency name is required" });
  if (!METHODS.includes(method)) return json(400, { error: "unknown delivery method" });

  // Everything the packet says is read as the supervisor, through RLS.
  const { data: c } = await asUser.from("cases")
    .select("id, org_id, state_code, status, created_at, decoy_accounts(label, platform), teams(name)")
    .eq("id", caseId).maybeSingle();
  if (!c) return json(404, { error: "case not found" });
  const { data: me } = await asUser.from("memberships").select("role")
    .eq("org_id", c.org_id).eq("user_id", user.id).eq("active", true).maybeSingle();
  if (me?.role !== "supervisor") return json(403, { error: "only a supervisor may hand off a case" });
  if (c.status !== "ready_for_review") return json(409, { error: `case must be ready for review (it is ${c.status})` });

  const [filesQ, msgsQ, factsQ] = await Promise.all([
    asUser.from("evidence_files")
      .select("id, seq, kind, storage_path, original_name, file_sha256, message_count, media_refs, uploaded_at, chain_hash")
      .eq("case_id", caseId).order("seq"),
    asUser.from("evidence_messages")
      .select("file_id, idx, sent_at, sent_at_raw, sender_side, sender_name, body, has_media")
      .eq("case_id", caseId),
    asUser.rpc("case_facts", { p_case: caseId }),
  ]);
  if (filesQ.error || msgsQ.error || factsQ.error) return json(500, { error: "could not read the case" });
  const files = filesQ.data ?? [];
  if (files.length === 0) return json(409, { error: "no evidence to hand off" });

  const refuse = async (reason: string, detail: Record<string, unknown>) => {
    await admin.rpc("log_handoff_refusal", { p_actor: user.id, p_case: caseId, p_reason: reason, p_detail: detail });
    return json(409, { error: reason, ...detail });
  };

  const { data: brokenAt } = await admin.rpc("verify_evidence_chain", { p_case: caseId });
  if (brokenAt != null) return await refuse("evidence chain is broken", { file_seq: brokenAt });

  // Re-read every original and check it against the hash recorded at upload.
  const packetFiles: PacketFile[] = [];
  for (const f of files) {
    const dl = await admin.storage.from(EVIDENCE).download(f.storage_path);
    if (dl.error || !dl.data) return await refuse("an evidence file is missing from storage", { file_seq: f.seq });
    const bytes = new Uint8Array(await dl.data.arrayBuffer());
    const expected = byteaHex(f.file_sha256);
    const actual = await sha256Hex(bytes);
    if (actual !== expected) return await refuse("an evidence file no longer matches its recorded hash", { file_seq: f.seq, expected, actual });
    packetFiles.push({
      seq: f.seq, kind: f.kind, originalName: f.original_name, sha256: actual, bytes,
      messageCount: f.message_count, mediaRefs: f.media_refs, uploadedAt: f.uploaded_at,
    });
  }

  const seqOf = new Map(files.map((f) => [f.id, f.seq as number]));
  const messages: PacketMessage[] = (msgsQ.data ?? [])
    .map((m) => ({ ...m, file_seq: seqOf.get(m.file_id)! }))
    .sort((a, b) =>
      (a.sent_at ?? "\uffff").localeCompare(b.sent_at ?? "\uffff") || a.file_seq - b.file_seq || a.idx - b.idx
    );
  const decoy = c.decoy_accounts as unknown as { label: string; platform: string } | null;
  const team = c.teams as unknown as { name: string } | null;

  const built = await buildPacket({
    caseId, decoyLabel: decoy?.label ?? "unknown", platform: decoy?.platform ?? "unknown",
    stateCode: c.state_code, teamName: team?.name ?? null, openedAt: c.created_at,
    agency, deliveryMethod: method,
    generatedAt: new Date().toISOString(), generatedBy: user.email ?? user.id,
    chainHead: byteaHex(files[files.length - 1].chain_hash),
    facts: (factsQ.data ?? []) as PacketFact[],
    messages, files: packetFiles,
  });

  const path = `${c.org_id}/${caseId}/${built.sha256}.zip`;
  const up = await admin.storage.from(PACKETS).upload(path, built.zip, { contentType: "application/zip", upsert: false });
  if (up.error) return json(500, { error: "could not store the packet" });

  const { data: handoffId, error: recErr } = await admin.rpc("record_handoff", {
    p_actor: user.id, p_case: caseId, p_agency: agency, p_method: method, p_packet_path: path,
    p_packet_sha256_hex: built.sha256, p_packet_size: built.zip.length, p_manifest: built.manifest,
  });
  if (recErr) {
    await admin.storage.from(PACKETS).remove([path]); // not recorded, so not a handoff
    return json(409, { error: recErr.message });
  }

  const link = await admin.storage.from(PACKETS).createSignedUrl(path, LINK_SECONDS, { download: true });
  return json(201, {
    handoff_id: handoffId, sha256: built.sha256, size: built.zip.length,
    url: link.data?.signedUrl ?? null, expires_in: LINK_SECONDS,
  });
});
