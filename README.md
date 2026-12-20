# PredPoach case desk

Internal case-management and evidence tool for decoy teams that hand cases
to ICAC task forces and local law enforcement. Not public-facing.

## Step 1 (this commit): backbone

`supabase/migrations/20261220000001_core.sql`

| Piece | What it does |
|---|---|
| Organizations, teams, memberships | One role per person per org. Same structure for 3 people or 300. |
| Roles | operator, supervisor, liaison, admin, auditor, agency_viewer |
| Row-level security | On for every table. No policy means no access. |
| Audit log | Append-only, SHA-256 hash-chained per org. `verify_audit_chain(org)` returns the first broken row, or null. |
| State rules | Versioned row per state + DC. All start `unreviewed`, which blocks new cases. Only a reviewed migration can change them, and a reviewed row needs counsel's name and date. |
| `case_route(state)` | `team`, `agency_decoy` (officer-only states), or `blocked` |
| Decoy identifiers | No read policy at all. `reveal_decoy_identifiers(decoy, reason)` checks supervisor/liaison, requires a reason, and logs before returning. |

State notes are research leads, not legal conclusions. Counsel signs off
each state before it opens.

## Step 2: evidence intake

`supabase/migrations/20261220000002_evidence.sql`, `supabase/functions/ingest-evidence/`, `supabase/functions/_shared/parsers.ts`

How a chat export becomes evidence:

1. The operator uploads the platform's own export to the `ingest-evidence` Edge Function: Telegram Desktop's single-chat JSON, or WhatsApp's "Export chat" with **Without media**.
2. The function checks who's signed in with Supabase Auth, hashes the raw bytes (SHA-256), and refuses anything that isn't UTF-8 text: zips, images, video, audio, PDFs.
3. It parses the export into messages. Any photo, video, sticker or file the chat referenced is counted and flagged on its message, but no file name or path is kept.
4. It stores the raw file in the private `evidence-raw` bucket with upsert off, then calls `register_evidence()` with the service role.
5. `register_evidence()` checks the uploader is an operator or supervisor in that case's org and that the case is still open. It inserts the messages and the file row, then extends the case's hash chain and writes an audit entry crediting the uploader.

| Piece | What it does |
|---|---|
| `cases` (minimal) | Only supervisors open cases, and only where `case_route()` says `team`. Step 3 builds the rest. |
| `evidence_files` | One row per export, append-only. Its chain hash covers the raw file's SHA-256 **and** a digest of every parsed message. |
| `evidence_messages` | Parsed messages, append-only, each pointing to its source file and position. It keeps both the raw timestamp text and a UTC time. |
| `verify_evidence_chain(case)` | Returns the seq of the first file whose metadata or messages changed, or null if nothing did. |
| `register_evidence()` | Service role only. If app users could call it, an operator could register a hash that doesn't match the stored file. |
| `preview=true` | Parses and returns the participants and first messages without storing anything. The UI uses it to pick the decoy and confirm the date format. |

WhatsApp exports carry no time zone, and their date order follows the phone's locale. The operator supplies both. When the day is 13 or later, a wrong order produces null timestamps instead of wrong ones. When the day is 12 or under, the order is ambiguous, which is why the preview step exists. The raw text is always kept.

**Limits, stated plainly**
- The bucket is write-once by policy: app users have no storage access, and the function never overwrites. The service role could still delete a file. A deletion or swap shows up as a hash mismatch, but it isn't physically prevented. S3 Object Lock (WORM) closes that gap and is planned for hardening.
- RFC 3161 timestamps come in a later step, in their own table, because evidence rows can never be updated.
- The Edge Function has been type-checked and linted with Deno 2.9. It hasn't run against a live Supabase project yet.

## Tests

    tests/run.sh                                                   # SQL: 43 checks on a throwaway Postgres 16 (run as non-root)
    node --experimental-strip-types --test tests/parsers.test.ts   # parsers: 10 tests (Node 22+; also passes under `deno test`)

The SQL tests use a small Supabase stand-in (`tests/supabase_stub.sql`).

## Next

- Step 3: case workflow, message tags, the "Facts for agency review" panel
- Step 4: handoff packet (PDF summary, original exports, hash manifest, chain verification report)
