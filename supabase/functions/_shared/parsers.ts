// Chat-export parsers for the ingest-evidence function.
//
// Pure functions with no I/O, so they run the same under Deno (Edge Function)
// and Node (tests). Written with erasable TypeScript only (no enums or
// namespaces) so Node can run them with --experimental-strip-types.
//
// Hard line: these parsers never return media. When an export references a
// photo, video, sticker or file, the message gets hasMedia = true and the
// reference is counted, but no file name or path is kept.

export type SenderSide = "decoy" | "other" | "system";

export interface ParsedMessage {
  idx: number;
  platform_id: string | null;
  sent_at: string | null;      // ISO 8601 UTC, or null if unparseable
  sent_at_raw: string;         // exactly as the export wrote it
  sender_side: SenderSide;
  sender_name: string;
  body: string;
  has_media: boolean;
}

export interface ParseResult {
  messages: ParsedMessage[];
  participants: string[];      // distinct non-system senders, for the "which one is the decoy" picker
  mediaRefs: number;
}

export class ExportError extends Error {}

// ---------------------------------------------------------------------------
// Upload sniffing: refuse anything that isn't plain UTF-8 text before parsing.
// ---------------------------------------------------------------------------
const MAGIC: Array<[string, number[], number]> = [
  ["ZIP archive (WhatsApp exports with media come as a zip; export 'Without media')", [0x50, 0x4b, 0x03, 0x04], 0],
  ["JPEG image", [0xff, 0xd8, 0xff], 0],
  ["PNG image", [0x89, 0x50, 0x4e, 0x47], 0],
  ["GIF image", [0x47, 0x49, 0x46, 0x38], 0],
  ["WebP/RIFF media", [0x52, 0x49, 0x46, 0x46], 0],
  ["PDF", [0x25, 0x50, 0x44, 0x46], 0],
  ["MP4/MOV/HEIC media", [0x66, 0x74, 0x79, 0x70], 4],
  ["Ogg audio", [0x4f, 0x67, 0x67, 0x53], 0],
];

/** Returns a reason to reject the upload, or null if it looks like UTF-8 text. */
export function rejectReason(bytes: Uint8Array): string | null {
  if (bytes.length === 0) return "empty file";
  for (const [label, sig, offset] of MAGIC) {
    if (bytes.length >= offset + sig.length && sig.every((b, i) => bytes[offset + i] === b)) {
      return `refused: ${label}. Only text chat exports are accepted; media is never stored.`;
    }
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return "refused: not valid UTF-8 text";
  }
  if (bytes.includes(0)) return "refused: binary content";
  return null;
}

export function decodeText(bytes: Uint8Array): string {
  let text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // BOM
  return text;
}

// ---------------------------------------------------------------------------
// Time zones: wall-clock time in an IANA zone -> UTC, DST-aware, via Intl.
// ---------------------------------------------------------------------------
function zoneOffsetMs(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(utcMs));
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - utcMs;
}

export function zonedToUtcIso(
  y: number, mo: number, d: number, h: number, mi: number, s: number, timeZone: string,
): string | null {
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  const check = new Date(wall);
  if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) return null; // e.g. Feb 30
  let utc = wall - zoneOffsetMs(wall, timeZone);
  utc = wall - zoneOffsetMs(utc, timeZone); // second pass settles DST edges
  return new Date(utc).toISOString();
}

export function assertTimeZone(timeZone: string): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new ExportError(`unknown time zone: ${timeZone}`);
  }
}

// ---------------------------------------------------------------------------
// Telegram Desktop: "Export chat history" -> Machine-readable JSON, one chat.
// ---------------------------------------------------------------------------
type TgText = string | Array<string | { type?: string; text?: string }>;

function tgText(t: TgText | undefined): string {
  if (t == null) return "";
  if (typeof t === "string") return t;
  return t.map((p) => (typeof p === "string" ? p : p.text ?? "")).join("");
}

interface TgMessage {
  id?: number | string;
  type?: string;
  date?: string;
  date_unixtime?: string;
  from?: string | null;
  from_id?: string;
  actor?: string | null;
  actor_id?: string;
  action?: string;
  text?: TgText;
  [key: string]: unknown;
}

const TG_MEDIA_KEYS = ["photo", "file", "thumbnail", "media_type", "sticker_emoji", "contact_vcard"];

export function parseTelegramJson(text: string, decoySender: string, requireDecoy = true): ParseResult {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    throw new ExportError("not valid JSON");
  }
  if (root === null || typeof root !== "object") {
    throw new ExportError("not a Telegram single-chat export");
  }
  if ("chats" in root) {
    throw new ExportError("this is a whole-account export; export a single chat instead");
  }
  const raw = (root as { messages?: unknown }).messages;
  if (!Array.isArray(raw)) {
    throw new ExportError("not a Telegram single-chat export (no messages array)");
  }
  const tgMessages = raw as TgMessage[];

  const messages: ParsedMessage[] = [];
  const participants = new Set<string>();
  let mediaRefs = 0;

  for (const m of tgMessages) {
    const isService = m.type === "service";
    const name: string = String(m.from ?? m.actor ?? m.from_id ?? m.actor_id ?? "");
    const id: string = String(m.from_id ?? m.actor_id ?? "");
    const hasMedia = TG_MEDIA_KEYS.some((k) => k in m);
    if (hasMedia) mediaRefs++;

    const unix = Number(m.date_unixtime);
    const sentAt = Number.isFinite(unix) && unix > 0 ? new Date(unix * 1000).toISOString() : null;

    let side: SenderSide;
    if (isService) side = "system";
    else {
      side = name === decoySender || (id !== "" && id === decoySender) ? "decoy" : "other";
      participants.add(name);
    }

    messages.push({
      idx: messages.length,
      platform_id: m.id != null ? String(m.id) : null,
      sent_at: sentAt,
      sent_at_raw: String(m.date ?? ""),
      sender_side: side,
      sender_name: name,
      body: isService ? String(m.action ?? "") + (tgText(m.text) ? `: ${tgText(m.text)}` : "") : tgText(m.text),
      has_media: hasMedia,
    });
  }

  const ids = new Set(tgMessages.filter((m) => m.type !== "service").map((m) => String(m.from_id ?? "")));
  if (requireDecoy && !participants.has(decoySender) && !ids.has(decoySender)) {
    throw new ExportError(`decoy "${decoySender}" is not a sender in this export`);
  }
  return { messages, participants: [...participants].sort(), mediaRefs };
}

// ---------------------------------------------------------------------------
// WhatsApp: "Export chat" -> "Without media" -> .txt
// Handles Android ("12/20/26, 1:37 PM - Name: text") and iOS
// ("[12/20/26, 1:37:55 PM] Name: text"), 12- or 24-hour clocks, and
// multi-line messages. The export has no time zone and its date order
// depends on the phone's locale, so the operator must supply both.
// ---------------------------------------------------------------------------
export type DateOrder = "MDY" | "DMY";

const WA_LINE = new RegExp(
  "^[\\u200e\\u200f]?\\[?" +
  "(\\d{1,2})[/.\\-](\\d{1,2})[/.\\-](\\d{2,4}),?[ \\u00a0]+" +
  "(\\d{1,2}):(\\d{2})(?::(\\d{2}))?" +
  "(?:[ \\u00a0\\u202f]*([AaPp])\\.?[ \\u00a0\\u202f]?[Mm]\\.?)?" +
  "\\]?(?:[ \\u00a0]+-[ \\u00a0]+|[ \\u00a0]+)" +
  "(.*)$",
);

const WA_MEDIA = [
  /^[\u200e\u200f]?<Media omitted>$/i,
  /^[\u200e\u200f]?<attached: [^>]+>$/i,
  /^[\u200e\u200f]?.+ \(file attached\)$/i,
  /^[\u200e\u200f]?(image|video|audio|sticker|GIF|document|Contact card) omitted$/i,
];

export function parseWhatsAppTxt(
  text: string, decoySender: string, dateOrder: DateOrder, timeZone: string, requireDecoy = true,
): ParseResult {
  assertTimeZone(timeZone);
  const lines = text.split(/\r\n|\n|\r/);
  const messages: ParsedMessage[] = [];
  const participants = new Set<string>();
  let mediaRefs = 0;
  let current: ParsedMessage | null = null;

  const finish = () => {
    if (!current) return;
    const media = WA_MEDIA.some((re) => re.test(current!.body.trim()));
    if (media) {
      current.has_media = true;
      current.body = "";
      mediaRefs++;
    }
    messages.push(current);
    current = null;
  };

  for (const line of lines) {
    const m = WA_LINE.exec(line);
    if (!m) {
      if (current) current.body += "\n" + line;
      else if (line.trim() !== "") throw new ExportError("file doesn't start with a WhatsApp message line");
      continue;
    }
    finish();
    const [, a, b, yRaw, hRaw, mi, sRaw, ampm, rest] = m;
    const [mo, d] = dateOrder === "MDY" ? [Number(a), Number(b)] : [Number(b), Number(a)];
    let y = Number(yRaw);
    if (y < 100) y += 2000;
    let h = Number(hRaw);
    if (ampm) {
      const pm = ampm.toLowerCase() === "p";
      if (h < 1 || h > 12) h = 99; // invalid -> null timestamp
      else h = (h % 12) + (pm ? 12 : 0);
    }
    const sentAt = zonedToUtcIso(y, mo, d, h, Number(mi), Number(sRaw ?? 0), timeZone);
    const raw = line.slice(0, line.length - rest.length).replace(/[\s\-\]]+$/, "").replace(/^[\u200e\u200f\[]+/, "");

    const sep = rest.indexOf(": ");
    let name = "", body = rest, side: SenderSide = "system";
    if (sep > 0) {
      name = rest.slice(0, sep).replace(/^[\u200e\u200f]+/, "");
      body = rest.slice(sep + 2);
      side = name === decoySender ? "decoy" : "other";
      participants.add(name);
    }
    current = {
      idx: messages.length, platform_id: null, sent_at: sentAt, sent_at_raw: raw,
      sender_side: side, sender_name: name, body, has_media: false,
    };
  }
  finish();

  if (messages.length === 0) throw new ExportError("no messages found");
  if (requireDecoy && !participants.has(decoySender)) {
    throw new ExportError(`decoy "${decoySender}" is not a sender in this export`);
  }
  return { messages, participants: [...participants].sort(), mediaRefs };
}
