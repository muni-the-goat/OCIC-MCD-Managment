-- A Coordinator or an Admin may submit a report on behalf of someone in another
-- department.
--
-- "reports: insert own" lets every account file reports as itself and nobody
-- else. The teams have asked for the Coordinator to be able to file one for a
-- department, under the name of a person in it. The report is that person's:
-- it is in their list, they can revise it, and its spend counts towards their
-- department.
--
-- Those two roles and no other. It was asked for as part of the Coordinator's
-- job and then for the Admin as well; a Head of Department is deliberately not
-- included, so this does not use is_privileged().
--
-- What is new:
--
--   submitted_by   who filed the report, when that is not its author. Null on
--                  every report an author files themselves, and on every report
--                  that exists today. Without it a report would sit under
--                  somebody's name with nothing to say they did not write it.
--
-- What the database holds to, whatever the app sends:
--
--   Submitted only  never a draft. A Coordinator cannot see another person's
--                   draft, so they could not come back to one, and an Admin
--                   follows the same rule rather than a second one.
--
--   The person      has a department, and is not on the projects side, whose
--                   accounts read no marketing report.
--
--   The record      submitted_by is always the account that did it, nobody
--                   else can claim or name one, and it cannot be edited after.
--
-- Changes no data. Safe to run more than once.

alter table public.reports
  add column if not exists submitted_by uuid
  references public.profiles (id) on delete set null;

-- ===========================================================================
-- Who may, and for whom
-- ===========================================================================

create or replace function public.submits_for_others()
returns boolean
language sql
security definer
set search_path = public
stable
as $$
  select coalesce(public.user_role()::text, '') in ('admin', 'coordinator');
$$;

grant execute on function public.submits_for_others() to authenticated;

create or replace function public.can_be_submitted_for(pid uuid)
returns boolean
language sql
security definer
set search_path = public
stable
as $$
  select exists (
    select 1
    from public.profiles p
    where p.id = pid
      and p.department is not null
      and p.role::text not in ('vice_president', 'vp_assistant')
  );
$$;

grant execute on function public.can_be_submitted_for(uuid) to authenticated;

-- ===========================================================================
-- Filing one
-- ===========================================================================

-- As 0001 left it, plus the last line: an author filing their own report cannot
-- say that somebody else did.
drop policy if exists "reports: insert own" on public.reports;
create policy "reports: insert own" on public.reports
  for insert to authenticated
  with check (
    author_id = auth.uid()
    and status in ('draft', 'submitted')
    and submitted_by is null
  );

drop policy if exists "reports: insert for someone else" on public.reports;
create policy "reports: insert for someone else" on public.reports
  for insert to authenticated
  with check (
    public.submits_for_others()
    and author_id <> auth.uid()
    and public.can_be_submitted_for(author_id)
    and submitted_by = auth.uid()
    and status = 'submitted'
    and reviewed_by is null
    and reviewed_at is null
  );

-- ===========================================================================
-- Keeping the record
--
-- Beside enforce_report_author_unchanged() rather than inside it: that one lets
-- an Admin and a Head of Department through, and this has no exceptions. As
-- there, auth.uid() is null in the SQL editor and for the service role, which
-- is also how deleting an account gets to clear the column.
-- ===========================================================================

create or replace function public.enforce_report_submitted_by_unchanged()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  if new.submitted_by is distinct from old.submitted_by
    and auth.uid() is not null then
    raise exception 'You cannot change who submitted a report';
  end if;

  return new;
end;
$$;

drop trigger if exists reports_enforce_submitted_by_unchanged on public.reports;
create trigger reports_enforce_submitted_by_unchanged
  before update of submitted_by on public.reports
  for each row execute function public.enforce_report_submitted_by_unchanged();
