// Run: node --experimental-strip-types --test tests/parsers.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ExportError, parseTelegramJson, parseWhatsAppTxt, rejectReason, zonedToUtcIso,
} from "../supabase/functions/_shared/parsers.ts";

const enc = (s: string) => new TextEncoder().encode(s);

test("rejects media and archives by magic bytes", () => {
  assert.match(rejectReason(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2]))!, /ZIP/);
  assert.match(rejectReason(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))!, /JPEG/);
  assert.match(rejectReason(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))!, /PNG/);
  assert.match(rejectReason(new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]))!, /MP4/);
  assert.match(rejectReason(new Uint8Array([0xc3, 0x28]))!, /UTF-8/);
  assert.equal(rejectReason(new Uint8Array()), "empty file");
  assert.equal(rejectReason(enc('{"messages":[]}')), null);
});

test("time zones are DST-aware", () => {
  // Los Angeles: PST (-8) in December, PDT (-7) in July
  assert.equal(zonedToUtcIso(2026, 12, 20, 13, 37, 0, "America/Los_Angeles"), "2026-12-20T21:37:00.000Z");
  assert.equal(zonedToUtcIso(2026, 7, 4, 13, 37, 0, "America/Los_Angeles"), "2026-07-04T20:37:00.000Z");
  assert.equal(zonedToUtcIso(2026, 2, 30, 1, 0, 0, "UTC"), null);
});

const telegram = JSON.stringify({
  name: "Demo chat", type: "personal_chat", id: 1,
  messages: [
    { id: 10, type: "message", date: "2026-12-20T05:00:00", date_unixtime: "1797742800",
      from: "Other Party", from_id: "user111", text: "hey" },
    { id: 11, type: "message", date: "2026-12-20T05:01:00", date_unixtime: "1797742860",
      from: "Decoy 07", from_id: "user222", text: ["im ", { type: "bold", text: "14" }] },
    { id: 12, type: "message", date: "2026-12-20T05:02:00", date_unixtime: "1797742920",
      from: "Other Party", from_id: "user111", photo: "photos/photo_1.jpg", width: 1, height: 1, text: "" },
    { id: 13, type: "service", date: "2026-12-20T05:03:00", date_unixtime: "1797742980",
      actor: "Other Party", actor_id: "user111", action: "clear_history", text: "" },
  ],
});

test("telegram: sides, entities, media flagged without paths", () => {
  const r = parseTelegramJson(telegram, "Decoy 07");
  assert.equal(r.messages.length, 4);
  assert.deepEqual(r.participants, ["Decoy 07", "Other Party"]);
  assert.equal(r.messages[0].sender_side, "other");
  assert.equal(r.messages[1].sender_side, "decoy");
  assert.equal(r.messages[1].body, "im 14");
  assert.equal(r.messages[1].sent_at, new Date(1797742860 * 1000).toISOString());
  assert.equal(r.messages[2].has_media, true);
  assert.ok(!JSON.stringify(r).includes("photo_1.jpg"), "media path must not survive parsing");
  assert.equal(r.mediaRefs, 1);
  assert.equal(r.messages[3].sender_side, "system");
  assert.equal(r.messages[3].body, "clear_history");
});

test("telegram: decoy can be matched by from_id", () => {
  assert.equal(parseTelegramJson(telegram, "user222").messages[1].sender_side, "decoy");
});

test("telegram: refuses whole-account exports and unknown decoys", () => {
  assert.throws(() => parseTelegramJson('{"chats":{"list":[]}}', "x"), ExportError);
  assert.throws(() => parseTelegramJson(telegram, "Nobody"), /not a sender/);
  assert.throws(() => parseTelegramJson("nope", "x"), /not valid JSON/);
});

const android = [
  "12/20/26, 1:37 PM - Messages and calls are end-to-end encrypted. No one outside of this chat, not even WhatsApp, can read or listen to them.",
  "12/20/26, 1:37 PM - Other Party: hey",
  "12/20/26, 1:38 PM - Decoy 07: hi. im 14",
  "12/20/26, 1:39 PM - Other Party: first line",
  "second line",
  "12/20/26, 1:40 PM - Other Party: <Media omitted>",
  "12/20/26, 12:05 AM - Other Party: midnight check",
].join("\n");

test("whatsapp android: system line, multi-line, media omitted, 12-hour clock", () => {
  const r = parseWhatsAppTxt(android, "Decoy 07", "MDY", "America/Chicago");
  assert.equal(r.messages.length, 6);
  assert.equal(r.messages[0].sender_side, "system");
  assert.equal(r.messages[1].sender_side, "other");
  assert.equal(r.messages[2].sender_side, "decoy");
  assert.equal(r.messages[3].body, "first line\nsecond line");
  assert.equal(r.messages[4].has_media, true);
  assert.equal(r.messages[4].body, "");
  assert.equal(r.mediaRefs, 1);
  assert.equal(r.messages[1].sent_at, "2026-12-20T19:37:00.000Z"); // CST = UTC-6
  assert.equal(r.messages[1].sent_at_raw, "12/20/26, 1:37 PM");
  assert.equal(r.messages[5].sent_at, "2026-12-20T06:05:00.000Z"); // 12:05 AM
});

const ios = [
  "\u200e[20/12/2026, 13:37:55] Other Party: hey",
  "[20/12/2026, 13:38:02] Decoy 07: hi",
  "\u200e[20/12/2026, 13:39:00] Other Party: \u200e<attached: 00000012-PHOTO-2026-12-20-13-39-00.jpg>",
  "[20/12/2026, 13:40:00] Other Party: \u200eimage omitted",
].join("\r\n");

test("whatsapp ios: brackets, seconds, 24-hour, day-first, attachments", () => {
  const r = parseWhatsAppTxt(ios, "Decoy 07", "DMY", "Europe/London");
  assert.equal(r.messages.length, 4);
  assert.equal(r.messages[0].sent_at, "2026-12-20T13:37:55.000Z");
  assert.equal(r.messages[0].sent_at_raw, "20/12/2026, 13:37:55");
  assert.equal(r.messages[1].sender_side, "decoy");
  assert.equal(r.messages[2].has_media, true);
  assert.equal(r.messages[3].has_media, true);
  assert.ok(!JSON.stringify(r).includes("PHOTO"), "attachment name must not survive parsing");
  assert.equal(r.mediaRefs, 2);
});

test("whatsapp: narrow no-break space before PM (newer iOS)", () => {
  const r = parseWhatsAppTxt("[12/20/26, 1:37:55\u202fPM] Decoy 07: hi", "Decoy 07", "MDY", "UTC");
  assert.equal(r.messages[0].sent_at, "2026-12-20T13:37:55.000Z");
});

test("whatsapp: wrong date order gives null timestamps, not wrong ones", () => {
  const r = parseWhatsAppTxt("12/20/26, 1:37 PM - Decoy 07: hi", "Decoy 07", "DMY", "UTC");
  assert.equal(r.messages[0].sent_at, null); // month 20 doesn't exist
  assert.equal(r.messages[0].sent_at_raw, "12/20/26, 1:37 PM");
});

test("whatsapp: refuses non-exports, unknown decoys and bad zones", () => {
  assert.throws(() => parseWhatsAppTxt("hello world", "x", "MDY", "UTC"), ExportError);
  assert.throws(() => parseWhatsAppTxt(android, "Nobody", "MDY", "UTC"), /not a sender/);
  assert.throws(() => parseWhatsAppTxt(android, "Decoy 07", "MDY", "Mars/Olympus"), /time zone/);
});

test("preview mode parses without knowing the decoy", () => {
  assert.deepEqual(parseTelegramJson(telegram, "", false).participants, ["Decoy 07", "Other Party"]);
  assert.equal(parseWhatsAppTxt(android, "", "MDY", "UTC", false).messages[2].sender_side, "other");
});
