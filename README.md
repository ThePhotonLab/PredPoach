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

## Tests

Runs the migration on a throwaway local Postgres 16 with a small Supabase
stand-in (`tests/supabase_stub.sql`), then 21 permission and integrity checks.

    tests/run.sh          # must run as a non-root user

## Next

- Step 2: evidence intake (raw export hashed and stored write-once, parsed messages linked to source hash, evidence chain + RFC 3161 timestamps, media rejected by default)
- Step 3: cases, message tags, facts-for-agency-review panel
- Step 4: handoff packet
