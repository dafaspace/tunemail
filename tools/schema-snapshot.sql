-- Schema snapshot: the live tables, constraints, indexes, policies, triggers and
-- grants of the public schema, as ONE text cell to save into the repo.
--
-- Why (review of 8 Nov 2026, finding 107): the migrations start at 002, and the
-- five main tables, their RLS policies and several hand-added columns (isrc on
-- playlist_tracks among them) exist nowhere in the repository. A new project, a
-- region move or a restore could not be built from it.
--
-- Run in Supabase -> SQL Editor. It only reads. Copy the single cell of the
-- result into docs/schema-YYYY-MM-DD.sql and commit it. Re-run after any
-- migration that changes tables or policies.

with
cols as (
  select c.table_name,
         string_agg(format('  %I %s%s%s', c.column_name, c.data_type,
                   case when c.is_nullable = 'NO' then ' not null' else '' end,
                   case when c.column_default is not null then ' default ' || c.column_default else '' end),
                   E',\n' order by c.ordinal_position) as body
    from information_schema.columns c
   where c.table_schema = 'public'
   group by c.table_name
),
cons as (
  select cl.relname as table_name,
         string_agg(format('  constraint %I %s', co.conname, pg_get_constraintdef(co.oid)), E',\n' order by co.conname) as body
    from pg_constraint co join pg_class cl on cl.oid = co.conrelid
    join pg_namespace n on n.oid = cl.relnamespace
   where n.nspname = 'public'
   group by cl.relname
),
idx as (
  select tablename as table_name, string_agg(indexdef || ';', E'\n' order by indexname) as body
    from pg_indexes where schemaname = 'public' group by tablename
),
pol as (
  select tablename as table_name,
         string_agg(format('create policy %I on public.%I as %s for %s to %s%s%s;',
                   policyname, tablename, permissive, cmd, array_to_string(roles, ', '),
                   coalesce(' using (' || qual || ')', ''),
                   coalesce(' with check (' || with_check || ')', '')), E'\n' order by policyname) as body
    from pg_policies where schemaname = 'public' group by tablename
),
trg as (
  select event_object_table as table_name,
         string_agg(format('-- trigger %s: %s %s -> %s', trigger_name, action_timing, event_manipulation, action_statement),
                    E'\n' order by trigger_name) as body
    from information_schema.triggers where trigger_schema = 'public' group by event_object_table
),
grt as (
  select table_name, string_agg(format('-- grant %s to %s', privilege_type, grantee), E'\n' order by grantee, privilege_type) as body
    from information_schema.role_table_grants
   where table_schema = 'public' and grantee in ('anon', 'authenticated')
   group by table_name
),
rls as (
  select relname as table_name, relrowsecurity as on_
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind = 'r'
),
fns as (
  select string_agg(pg_get_functiondef(p.oid) || ';', E'\n\n' order by p.proname) as body
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public'
)
select '-- Tunemail schema snapshot, ' || now()::date || E'\n\n' ||
       string_agg(
         format(E'create table public.%I (\n%s%s\n);\n%s\n%s\n%s\n%s\n%s\n',
           cols.table_name, cols.body,
           coalesce(E',\n' || cons.body, ''),
           case when rls.on_ then format('alter table public.%I enable row level security;', cols.table_name) else '-- RLS OFF' end,
           coalesce(idx.body, ''), coalesce(pol.body, '-- no policies'), coalesce(trg.body, ''), coalesce(grt.body, '')),
         E'\n' order by cols.table_name)
       || E'\n-- functions\n' || coalesce((select body from fns), '')
       as snapshot
  from cols
  left join cons using (table_name)
  left join idx using (table_name)
  left join pol using (table_name)
  left join trg using (table_name)
  left join grt using (table_name)
  left join rls using (table_name);
