-- LOCAL DEMO ONLY. `supabase db reset` runs this on a local stack; it is
-- never applied to a hosted project by `supabase db push`.
--
-- "ZZ" is not a real state. It exists so the demo can open cases without
-- marking any real state as reviewed. Real states are only ever marked
-- reviewed by a migration carrying counsel's name.
insert into public.state_rules (state_code, version, decoy_status, notes, reviewed_by, reviewed_at)
values ('ZZ', 1, 'civilian_ok', 'DEMO STATE. Not a real jurisdiction. Not a legal review.',
        'DEMO SEED - NOT A LEGAL REVIEW', current_date);
