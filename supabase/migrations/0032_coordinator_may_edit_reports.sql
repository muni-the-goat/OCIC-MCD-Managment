-- A Coordinator may edit any report the office has filed.
--
-- 0029 let them read every submitted report and 0030 let them decide on one,
-- and both said the same thing about editing: untouched. So a Coordinator who
-- found a wrong figure could only reject the report and wait for its author to
-- fix it. The office has asked for them to be able to fix it themselves.
--
-- What changes:
--
--   Editing    any report that is not a draft, of either type: its fields, its
--              line items and its attachments. The edited report goes back to
--              'submitted' and its previous review is cleared, which is the
--              rule every other edit to a reviewed report already follows.
--
-- What deliberately does not change:
--
--   Drafts     still private to their author. A Coordinator cannot see one, so
--              they cannot edit one, and they cannot turn a filed report back
--              into one either: it would vanish from their own list.
--
--   Deleting   still Admin and Head of Department. Correcting somebody's work
--              and erasing it are different authorities.
--
--   The author a Coordinator's edit leaves the report belonging to whoever
--              filed it. See part 4, which is there because the policies alone
--              would not have held that.
--
-- Changes no data. Safe to run more than once.

-- ===========================================================================
-- 1. Who edits a report somebody else filed
--
-- The same set as reviews_reports() today, and its own function for the reason
-- canMarkReviewed() and canRejectReport() are two in src/lib/roles.ts: deciding
-- on a report and rewriting it are different questions, and the day they get
-- different answers this is where the difference goes.
-- ===========================================================================

create or replace function public.edits_filed_reports()
returns boolean
language sql
security definer
set search_path = public
stable
as $$
  select public.is_privileged()
      or coalesce(public.user_role()::text, '') = 'coordinator';
$$;

grant execute on function public.edits_filed_reports() to authenticated;

-- ===========================================================================
-- 2. The line items, the attachments and the storage bucket
--
-- All three ask can_edit_report(). The first two arms are as 0017 left them.
-- ===========================================================================

create or replace function public.can_edit_report(rid uuid)
returns boolean
language sql
security definer
set search_path = public
stable
as $$
  select exists (
    select 1
    from public.reports r
    where r.id = rid
      and (
        (r.author_id = auth.uid() and r.status in ('draft', 'rejected'))
        or public.is_privileged()
        or (r.status <> 'draft' and public.edits_filed_reports())
      )
  );
$$;

grant execute on function public.can_edit_report(uuid) to authenticated;

-- ===========================================================================
-- 3. The report itself
--
-- The row may only land on 'submitted' with no reviewer on it, so an edit can
-- never leave a changed report still carrying somebody's approval.
-- ===========================================================================

drop policy if exists "reports: edit filed" on public.reports;
create policy "reports: edit filed" on public.reports
  for update to authenticated
  using (status <> 'draft' and public.edits_filed_reports())
  with check (
    status = 'submitted'
    and reviewed_by is null
    and reviewed_at is null
    and public.edits_filed_reports()
  );

-- ===========================================================================
-- 4. Whose report it is
--
-- Postgres ORs the USING clauses of every update policy together, and the WITH
-- CHECK clauses separately. So a Coordinator could pass USING through the
-- policy above and WITH CHECK through "reports: author update", by writing
-- their own id into author_id: the report becomes theirs, as a draft its real
-- author can no longer see. A policy cannot compare the old row with the new
-- one, so a trigger does.
--
-- An Admin and a Head of Department keep the reach they had. auth.uid() is null
-- in the SQL editor and for the service role, so a migration that moves reports
-- between people, as 0027 did, still works.
-- ===========================================================================

create or replace function public.enforce_report_author_unchanged()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  if new.author_id is distinct from old.author_id
    and auth.uid() is not null
    and not public.is_privileged() then
    raise exception 'You cannot change who a report belongs to';
  end if;

  return new;
end;
$$;

drop trigger if exists reports_enforce_author_unchanged on public.reports;
create trigger reports_enforce_author_unchanged
  before update of author_id on public.reports
  for each row execute function public.enforce_report_author_unchanged();
