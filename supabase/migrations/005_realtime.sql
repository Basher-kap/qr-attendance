-- Live updates. Safe to run more than once. Run it in the Supabase SQL editor.
--
-- Lets signed-in devices hear about changes to classes, students and attendance as they happen, so
-- a scan made on one device shows on the others without a refresh.
-- Row level security still applies: a device only receives rows of its own account.
-- (Supabase sends only the id of a deleted row, and the app ignores ids it does not have.)

do $$
declare
  t text;
begin
  foreach t in array array['classes', 'students', 'attendance'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;
