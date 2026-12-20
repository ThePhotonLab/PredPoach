// Run: deno test --allow-read tests/packet.test.ts   (Deno 2; uses npm: imports)
import { assert, assertEquals, assertMatch, assertRejects } from "jsr:@std/assert@1";
import { unzipSync } from "npm:fflate@0.8.4";
import { buildPacket, pdfSafe, safeName, sha256Hex, type PacketInput } from "../supabase/functions/_shared/packet.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const original = enc.encode('{"messages":[{"id":1,"text":"hey 👋"}]}');

async function input(): Promise<PacketInput> {
  return {
    caseId: "11111111-2222-3333-4444-555555555555",
    decoyLabel: "Decoy 07", platform: "telegram", stateCode: "ZZ", teamName: "Team North",
    openedAt: "2026-12-18T01:00:00.000Z",
    agency: "Demo County Sheriff ICAC", deliveryMethod: "axon",
    generatedAt: "2026-12-20T15:00:00.000Z", generatedBy: "supervisor@demo.test",
    chainHead: "ab".repeat(32),
    facts: [
      { fact: "first_contact", file_seq: 1, idx: 0, sent_at: "2026-12-18T02:00:00.000Z", sent_at_raw: "2026-12-17T19:00:00", sender_side: "other", sender_name: "X", excerpt: "hey 👋", note: "" },
      { fact: "age_stated", file_seq: 1, idx: 1, sent_at: "2026-12-18T02:01:00.000Z", sent_at_raw: "2026-12-17T19:01:00", sender_side: "decoy", sender_name: "Decoy 07", excerpt: "im 14", note: "stated early" },
    ],
    messages: [
      { file_seq: 1, idx: 0, sent_at: "2026-12-18T02:00:00.000Z", sent_at_raw: "2026-12-17T19:00:00", sender_side: "other", sender_name: "X", body: "hey 👋", has_media: false },
      { file_seq: 1, idx: 1, sent_at: "2026-12-18T02:01:00.000Z", sent_at_raw: "2026-12-17T19:01:00", sender_side: "decoy", sender_name: "Decoy 07", body: "im 14\nwhy", has_media: false },
      { file_seq: 1, idx: 2, sent_at: null, sent_at_raw: "bad", sender_side: "other", sender_name: "X", body: "", has_media: true },
    ],
    files: [{ seq: 1, kind: "telegram_json", originalName: "../../result (1).json", sha256: await sha256Hex(original), bytes: original, messageCount: 3, mediaRefs: 1, uploadedAt: "2026-12-18T03:00:00.000Z" }],
  };
}

Deno.test("packet contains every part, and SHA256SUMS checks out", async () => {
  const { zip, sha256, manifest } = await buildPacket(await input());
  assertEquals(sha256, await sha256Hex(zip));
  const files = unzipSync(zip);
  assertEquals(Object.keys(files).sort(), [
    "README.txt", "SHA256SUMS", "manifest.json", "originals/01_result_1_.json", "summary.pdf", "transcript.txt",
  ]);
  // originals are byte-for-byte
  assertEquals(files["originals/01_result_1_.json"], original);
  // every SHA256SUMS line matches its file, and every other file is listed
  const lines = dec.decode(files["SHA256SUMS"]).trim().split("\n");
  assertEquals(lines.length, 5);
  for (const line of lines) {
    const [hash, path] = line.split("  ");
    assertEquals(await sha256Hex(files[path]), hash, path);
  }
  assertEquals(dec.decode(files["summary.pdf"].slice(0, 5)), "%PDF-");
  assertEquals((manifest.evidence_files as { sha256: string }[])[0].sha256, await sha256Hex(original));
});

Deno.test("transcript keeps real text, flags media, and marks unparsed times", async () => {
  const files = unzipSync((await buildPacket(await input())).zip);
  const t = dec.decode(files["transcript.txt"]);
  assert(t.includes("hey 👋"));
  assert(t.includes("    why"));
  assert(t.includes("[media referenced here: not stored]"));
  assert(t.includes("unparsed: bad"));
  assert(t.includes("[file 1, message 2]"));
});

Deno.test("same input gives the same bytes", async () => {
  const a = await buildPacket(await input());
  const b = await buildPacket(await input());
  assertEquals(a.sha256, b.sha256);
});

Deno.test("refuses a file whose bytes don't match the recorded hash", async () => {
  const i = await input();
  i.files[0].bytes = enc.encode("tampered");
  await assertRejects(() => buildPacket(i), Error, "does not match");
});

Deno.test("helpers", () => {
  assertEquals(pdfSafe("hi 👋 café — ok\nnext"), "hi ? café — ok next");
  assertMatch(safeName(3, "WhatsApp Chat with X.txt"), /^03_WhatsApp_Chat_with_X\.txt$/);
  assertEquals(safeName(1, "../../etc/passwd"), "01_etc_passwd");
});
