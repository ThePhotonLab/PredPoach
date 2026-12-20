// Builds the handoff packet: one zip an agency can verify on its own.
//
//   README.txt          what's inside and how to check it
//   summary.pdf         case details, integrity result, facts, file hashes
//   transcript.txt      every parsed message, in conversation order
//   manifest.json       machine-readable version of the above
//   originals/...       the exact exports as uploaded (byte-for-byte)
//   SHA256SUMS          `sha256sum -c SHA256SUMS` checks every file above
//
// Pure: no network, no clock, no randomness. The same input always gives
// the same bytes, so a packet can be rebuilt and compared later.

import { PDFDocument, type PDFFont, StandardFonts, rgb } from "npm:pdf-lib@1.17.1";
import { zipSync } from "npm:fflate@0.8.4";

export interface PacketFact {
  fact: string;
  file_seq: number;
  idx: number;
  sent_at: string | null;
  sent_at_raw: string;
  sender_side: string;
  sender_name: string;
  excerpt: string;
  note: string;
}

export interface PacketMessage {
  file_seq: number;
  idx: number;
  sent_at: string | null;
  sent_at_raw: string;
  sender_side: string;
  sender_name: string;
  body: string;
  has_media: boolean;
}

export interface PacketFile {
  seq: number;
  kind: string;
  originalName: string;
  sha256: string;
  bytes: Uint8Array;
  messageCount: number;
  mediaRefs: number;
  uploadedAt: string;
}

export interface PacketInput {
  caseId: string;
  decoyLabel: string;
  platform: string;
  stateCode: string;
  teamName: string | null;
  openedAt: string;
  agency: string;
  deliveryMethod: string;
  generatedAt: string;   // ISO 8601 UTC; also used as the zip and PDF timestamps
  generatedBy: string;   // the supervisor's email
  chainHead: string;     // hex chain hash of the last evidence file
  facts: PacketFact[];
  messages: PacketMessage[];
  files: PacketFile[];
}

export interface PacketResult {
  zip: Uint8Array;
  sha256: string;
  manifest: Record<string, unknown>;
}

const FACT_LABEL: Record<string, string> = {
  first_contact: "First contact",
  age_stated: "Age stated",
  meeting_proposed: "Meeting proposed",
  app_switch_requested: "Asked to switch apps",
  deletion_requested: "Asked to delete messages",
  image_requested: "Images requested",
  image_sent: "Image sent",
};

const enc = new TextEncoder();

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const side = (s: string) => (s === "decoy" ? "Decoy" : s === "other" ? "Other party" : "System");
const when = (iso: string | null, raw: string) => (iso ? iso.replace(".000Z", "Z") : `unparsed: ${raw}`);

/** File name safe for any OS, keeping the original's extension. */
export function safeName(seq: number, name: string): string {
  const cleaned = name.normalize("NFKD").replace(/[^\w.\-]+/g, "_").replace(/^[._]+/, "").slice(0, 80) || "export";
  return `${String(seq).padStart(2, "0")}_${cleaned}`;
}

// ---------------------------------------------------------------------------
// transcript.txt
// ---------------------------------------------------------------------------
export function transcript(input: PacketInput): string {
  const lines = [
    `Transcript for case ${input.caseId} (${input.decoyLabel}, ${input.platform})`,
    `Times are UTC. "raw" is the timestamp exactly as the export wrote it.`,
    `Reference format: [file #seq, message #idx] matches summary.pdf and manifest.json.`,
    "",
  ];
  for (const m of input.messages) {
    const ref = `[file ${m.file_seq}, message ${m.idx}]`;
    const body = m.has_media && m.body === "" ? "[media referenced here: not stored]" : m.body;
    lines.push(`${ref} ${when(m.sent_at, m.sent_at_raw)} (raw: ${m.sent_at_raw})`);
    lines.push(`  ${side(m.sender_side)}${m.sender_name ? ` (${m.sender_name})` : ""}:`);
    for (const l of body.split("\n")) lines.push(`    ${l}`);
    if (m.has_media && m.body !== "") lines.push("    [media referenced here: not stored]");
  }
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// summary.pdf
// ---------------------------------------------------------------------------
// Standard PDF fonts only cover Windows-1252. Anything outside it (emoji,
// other scripts) is shown as "?" here; transcript.txt keeps the real text.
const WIN1252_EXTRA = new Set([..."€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ"]);
export function pdfSafe(s: string): string {
  return [...s.replace(/\r?\n/g, " ").replace(/\t/g, " ")]
    .map((c) => {
      const code = c.codePointAt(0)!;
      return (code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || WIN1252_EXTRA.has(c) ? c : "?";
    })
    .join("");
}

class Writer {
  page;
  y = 0;
  constructor(private doc: PDFDocument, private font: PDFFont, private bold: PDFFont) {
    this.page = this.newPage();
  }
  private newPage() {
    const p = this.doc.addPage([612, 792]); // US Letter
    this.y = 742;
    return p;
  }
  private wrap(text: string, size: number, width: number, font: PDFFont): string[] {
    const out: string[] = [];
    let line = "";
    for (const word of pdfSafe(text).split(" ")) {
      let w = word;
      // break words longer than a line (hashes)
      while (font.widthOfTextAtSize(w, size) > width) {
        let i = w.length;
        while (i > 1 && font.widthOfTextAtSize(w.slice(0, i), size) > width) i--;
        if (line) { out.push(line); line = ""; }
        out.push(w.slice(0, i));
        w = w.slice(i);
      }
      const next = line ? `${line} ${w}` : w;
      if (font.widthOfTextAtSize(next, size) > width) { out.push(line); line = w; } else line = next;
    }
    if (line) out.push(line);
    return out.length ? out : [""];
  }
  text(s: string, opts: { size?: number; bold?: boolean; indent?: number; gap?: number; grey?: boolean } = {}) {
    const size = opts.size ?? 10;
    const font = opts.bold ? this.bold : this.font;
    const x = 50 + (opts.indent ?? 0);
    for (const l of this.wrap(s, size, 512 - (opts.indent ?? 0), font)) {
      if (this.y < 60) this.page = this.newPage();
      this.page.drawText(l, { x, y: this.y, size, font, color: opts.grey ? rgb(0.35, 0.35, 0.35) : rgb(0, 0, 0) });
      this.y -= size + 4;
    }
    this.y -= opts.gap ?? 2;
  }
  space(n = 8) { this.y -= n; }
}

export async function summaryPdf(input: PacketInput, fileSha: Map<number, string>): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const when0 = new Date(input.generatedAt);
  doc.setTitle(`Case handoff summary ${input.caseId}`);
  doc.setCreator("PredPoach case desk");
  doc.setProducer("PredPoach case desk");
  doc.setCreationDate(when0);
  doc.setModificationDate(when0);
  const w = new Writer(doc, await doc.embedFont(StandardFonts.Helvetica), await doc.embedFont(StandardFonts.HelveticaBold));

  w.text("Case handoff summary", { size: 16, bold: true, gap: 6 });
  w.text(`Prepared for: ${input.agency}   Delivery: ${input.deliveryMethod}`);
  w.text(`Generated ${when(input.generatedAt, input.generatedAt)} (UTC) by ${input.generatedBy}`, { grey: true });
  w.space();

  w.text("Case", { size: 12, bold: true });
  w.text(`Case ID: ${input.caseId}`);
  w.text(`Decoy account: ${input.decoyLabel} (${input.platform}). Account identifiers are provided separately by the team's liaison on request.`);
  w.text(`State: ${input.stateCode}   Team: ${input.teamName ?? "none"}   Opened: ${when(input.openedAt, input.openedAt)}`);
  w.space();

  w.text("Integrity", { size: 12, bold: true });
  w.text(`Evidence chain verified before this packet was built: every parsed message and file record matches the hash chain recorded at upload.`);
  w.text(`Every original export was re-read from storage and its SHA-256 matched the hash recorded when it was uploaded (${input.files.length} file${input.files.length === 1 ? "" : "s"}).`);
  w.text(`Chain head: ${input.chainHead}`, { grey: true });
  w.text(`To check this packet: run "sha256sum -c SHA256SUMS" in the unzipped folder.`, { grey: true });
  w.space();

  w.text("Facts for agency review", { size: 12, bold: true });
  if (input.facts.length === 0) w.text("No facts were tagged.", { grey: true });
  for (const f of input.facts) {
    w.text(`${FACT_LABEL[f.fact] ?? f.fact}  [file ${f.file_seq}, message ${f.idx}]`, { bold: true, gap: 0 });
    w.text(`${side(f.sender_side)} · ${when(f.sent_at, f.sent_at_raw)}`, { indent: 12, grey: true, gap: 0 });
    w.text(`"${f.excerpt}"`, { indent: 12, gap: 0 });
    if (f.note) w.text(`Note: ${f.note}`, { indent: 12, grey: true, gap: 0 });
    w.space(4);
  }
  w.text("Facts only. The agency decides which statute applies.", { bold: true });
  w.space();

  w.text("Evidence files", { size: 12, bold: true });
  for (const f of input.files) {
    w.text(`#${f.seq}  ${f.originalName}  (${f.kind}, ${f.messageCount} message${f.messageCount === 1 ? "" : "s"}${f.mediaRefs ? `, ${f.mediaRefs} media references not stored` : ""})`, { gap: 0 });
    w.text(`Uploaded ${when(f.uploadedAt, f.uploadedAt)}   SHA-256 ${fileSha.get(f.seq)}`, { indent: 12, grey: true });
  }
  w.space();

  w.text("Notes", { size: 12, bold: true });
  w.text("All times are UTC. transcript.txt also gives each timestamp exactly as the platform export wrote it.");
  w.text("Images, video and other media are never stored by this team. Where a chat referenced media, the transcript says so; the media itself is not in this packet.");
  w.text("The original exports in originals/ are byte-for-byte what was uploaded, and are the primary record. This summary and the transcript are derived from them.");

  return await doc.save({ useObjectStreams: false });
}

// ---------------------------------------------------------------------------
// The zip
// ---------------------------------------------------------------------------
export async function buildPacket(input: PacketInput): Promise<PacketResult> {
  const fileSha = new Map<number, string>();
  for (const f of input.files) {
    const actual = await sha256Hex(f.bytes);
    if (actual !== f.sha256) throw new Error(`file #${f.seq} does not match its recorded SHA-256`);
    fileSha.set(f.seq, actual);
  }

  const entries: Record<string, Uint8Array> = {};
  for (const f of input.files) entries[`originals/${safeName(f.seq, f.originalName)}`] = f.bytes;
  entries["transcript.txt"] = enc.encode(transcript(input));
  entries["summary.pdf"] = await summaryPdf(input, fileSha);
  entries["README.txt"] = enc.encode([
    `Handoff packet for case ${input.caseId}`,
    `Prepared ${input.generatedAt} (UTC) for ${input.agency}.`,
    "",
    "summary.pdf      case details, integrity check, facts for agency review, file hashes",
    "transcript.txt   every message, in order, with references to the original exports",
    "manifest.json    the same information in machine-readable form",
    "originals/       the chat exports exactly as uploaded; the primary record",
    "SHA256SUMS       SHA-256 of every file in this packet",
    "",
    "To verify nothing changed since this packet was built, unzip it and run:",
    "  sha256sum -c SHA256SUMS                     (Linux, macOS with coreutils)",
    "  shasum -a 256 -c SHA256SUMS                 (macOS)",
    "  Get-FileHash -Algorithm SHA256 <file>       (Windows PowerShell, one file at a time)",
    "",
  ].join("\n"));

  const listed = Object.keys(entries).sort();
  const manifest = {
    format: "predpoach-handoff/1",
    case_id: input.caseId,
    decoy_label: input.decoyLabel,
    platform: input.platform,
    state: input.stateCode,
    team: input.teamName,
    agency: input.agency,
    delivery_method: input.deliveryMethod,
    generated_at: input.generatedAt,
    generated_by: input.generatedBy,
    evidence_chain: { verified: true, head: input.chainHead },
    evidence_files: input.files.map((f) => ({
      seq: f.seq, kind: f.kind, original_name: f.originalName, packet_path: `originals/${safeName(f.seq, f.originalName)}`,
      sha256: fileSha.get(f.seq), size: f.bytes.length, messages: f.messageCount, media_refs_not_stored: f.mediaRefs,
      uploaded_at: f.uploadedAt,
    })),
    facts: input.facts.map((f) => ({
      fact: f.fact, file_seq: f.file_seq, message_idx: f.idx, sender_side: f.sender_side,
      sent_at: f.sent_at, sent_at_raw: f.sent_at_raw, excerpt: f.excerpt, note: f.note,
    })),
    files: await Promise.all(listed.map(async (p) => ({ path: p, sha256: await sha256Hex(entries[p]), size: entries[p].length }))),
  };
  entries["manifest.json"] = enc.encode(JSON.stringify(manifest, null, 2) + "\n");

  const sums: string[] = [];
  for (const p of Object.keys(entries).sort()) sums.push(`${await sha256Hex(entries[p])}  ${p}`);
  entries["SHA256SUMS"] = enc.encode(sums.join("\n") + "\n");

  const mtime = new Date(input.generatedAt);
  const zipInput: Record<string, [Uint8Array, { mtime: Date }]> = {};
  for (const p of Object.keys(entries).sort()) zipInput[p] = [entries[p], { mtime }];
  const zip = zipSync(zipInput, { level: 6 });
  return { zip, sha256: await sha256Hex(zip), manifest };
}
