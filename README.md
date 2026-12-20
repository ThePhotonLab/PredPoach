# PredPoach case desk

Internal case-management and evidence tool for decoy teams that hand cases
to ICAC task forces and local law enforcement. Not public-facing.

## Step 1: backbone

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

## Step 3: case workflow and facts panel

`supabase/migrations/20261220000003_case_workflow.sql`

**Who sees a case.** Supervisors, the liaison and auditors see every case in the org. Admins see that a case exists, but not its messages. Operators see only cases on their team or assigned to them, and they can upload to and tag only those cases. Reassigning a case moves that access with it.

**Status steps.** Every change goes through `set_case_status()` and is audited:

| From | To | Who | Note required |
|---|---|---|---|
| open | ready_for_review | operator or supervisor working the case | no |
| ready_for_review | open | supervisor (sent back) | yes |
| ready_for_review | handed_off | supervisor, only by building the packet (step 4) | no |
| open, ready_for_review, handed_off | closed | supervisor | yes |

**Tags.** `tag_message(message, kind, note)` records a fact on one message: `age_stated`, `meeting_proposed`, `app_switch_requested`, `deletion_requested`, `image_requested` or `image_sent`. Tags change only while the case is open. They are never edited or deleted: `retract_tag(tag, reason)` takes one out of the panel but keeps it on record, and the fact can be tagged again afterward.

**Facts for agency review.** `case_facts(case)` returns who made first contact (computed from the messages, not tagged), then every live tag. They come in conversation order, each with the sender, time, a 280-character excerpt, the tagger's note, and the exact message id. Images show as "[media: not stored]". There is no field for an offense or statute. The agency decides which statute applies.

## Step 4: handoff packet

`supabase/migrations/20261220000005_handoff.sql`, `supabase/functions/build-handoff/`, `supabase/functions/_shared/packet.ts`

A case becomes "handed off" only by building a packet. In the case view, a supervisor enters the agency and the delivery method (email link, Axon upload, paper or USB) and presses **Build packet and hand off**. The `build-handoff` function then:

1. Confirms the caller is a supervisor and the case is ready for review.
2. Runs `verify_evidence_chain()`, then **downloads every original export from storage and re-hashes it**. A missing file or a hash that differs from the one recorded at upload refuses the build and writes `handoff.refused` to the audit log. This catches a file swapped or deleted in storage, which the database alone can't see.
3. Builds one zip:

| File | What it is |
|---|---|
| `summary.pdf` | Case details, the integrity result, Facts for agency review with message references, and each file's SHA-256 |
| `transcript.txt` | Every message in order, in UTC plus the raw timestamp, with "[media referenced here: not stored]" where media was |
| `originals/` | The exports byte for byte, the primary record |
| `manifest.json` | All of the above, machine-readable |
| `SHA256SUMS` | Run `sha256sum -c SHA256SUMS` to check every file |

4. Stores the zip privately and calls `record_handoff()` (service role only), which writes an append-only `handoffs` row, moves the case to handed off and audits it as the supervisor. It returns a download link that expires after 10 minutes.

The same input always produces the same bytes, so a packet can be rebuilt and compared. Supervisors, the liaison and auditors can download a packet again later, and each download is audited. The packet carries the decoy's label, not their handle or phone number: the liaison provides those to the agency on request. Send the packet's SHA-256 to the agency by a separate channel, so they can confirm the file they received is the one you built.

## Two-step sign-in (MFA)

`supabase/migrations/20261220000004_require_mfa.sql`, `web/src/app/mfa/`

Everyone signs in with a password **and** a 6-digit code from an authenticator app (TOTP: Google Authenticator, Authy, 1Password and the like). The first time someone signs in, they scan a QR code to set it up.

It's enforced in the database, not just the web app. Supabase marks a password-only session `aal1` and a session with the second factor `aal2`. `has_role()`, `is_member()` and `can_read_case()` now all require `aal2`, and every policy and function goes through them, so a stolen password alone reads nothing: no organization, membership, case, decoy or audit entry. Only the public state-rules table stays readable. The web app's proxy sends `aal1` sessions to `/mfa`.

**Lost phone:** an admin removes the person's factor in the Supabase dashboard (Authentication, then the user, then MFA factors). The person then sets up a new one at their next sign-in. That reset isn't in the app's audit log yet, so record it by hand until hardening adds it.

## Pilot screen

`web/` is a Next.js 16 app over steps 1 to 3. It signs people in with Supabase Auth and reads everything as the signed-in user, so row-level security decides what each role sees. The web app never holds the service-role key.

- **Cases:** status counts, the cases you're allowed to see, and an "Open a case" form for supervisors that only lists states cleared for team-run decoys.
- **Case view:** a read-only chat log (decoy on the right, media shown only as "not stored"), tagging and retracting on each message, the Facts for agency review panel with links to each message, the status buttons your role allows, evidence files with their SHA-256 and a "Verify evidence chain" button, the identifier reveal for supervisors and the liaison (reason required, logged), and assignment for supervisors.
- **Add evidence:** upload a Telegram JSON or WhatsApp text export and preview it first. The preview shows who's in the chat so you can pick the decoy, and the first messages so you can check the dates. Nothing is stored until "Store as evidence."

### Run it locally with fake data

Needs Docker, Node 22+ and the Supabase CLI (`npx supabase`).

    npx supabase start                         # local Postgres, Auth, Storage, Edge Functions
    npx supabase db reset                      # applies the migrations and supabase/seed.sql (demo state "ZZ")
    npx supabase functions serve               # in its own terminal
    npx supabase status                        # shows the API URL, anon key and service-role key

    cd web
    npm install
    cp .env.example .env.local                 # paste the API URL and anon key
    SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_SERVICE_ROLE_KEY=... \
      DEMO_PASSWORD='something-long' npm run seed:demo
    npm run dev                                # http://localhost:3000

The upload function accepts browser calls only from origins listed in its `ALLOWED_ORIGINS` secret (default `http://localhost:3000`).

The seed creates six demo accounts (`supervisor@`, `operator1@`, `operator2@`, `liaison@`, `admin@` and `auditor@demo.test`), two teams, two decoys and two cases with mild, invented chats. It refuses to run against anything but a local URL. Each demo account sets up its authenticator app on first sign-in. The demo tags are written directly by the seed, so they have no audit entries. Signing in as each role shows the access rules at work: operator 2 can't see Team North's case, and the admin sees cases but not their messages.

**Not yet in the pilot screen:** display names for operators (assignment shows an ID prefix).

## Tests

    tests/run.sh                                                   # SQL: 118 checks on a throwaway Postgres 16 (run as non-root)
    node --experimental-strip-types --test tests/parsers.test.ts   # parsers: 11 tests (Node 22+; also passes under `deno test`)
    deno test --allow-read tests/packet.test.ts                      # handoff packet: 5 tests (Deno 2)
    cd web && npm run typecheck && npm run lint && npm run build     # web app

The SQL tests use a small Supabase stand-in (`tests/supabase_stub.sql`).

## Next

- Hardening: S3 Object Lock for evidence and packets, RFC 3161 timestamps, audit entries for admin MFA resets, a penetration test
- AI triage of finished Telegram exports (never live)
