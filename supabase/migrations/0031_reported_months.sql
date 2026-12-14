-- A month can be reported as $0.
--
-- Every month column on project_report_items is `not null default 0`, so until
-- now a month nobody had entered and a month that genuinely sold nothing were
-- the same row of zeros. The app read every zero as "not reported yet", which
-- is why a project with no sales in November had no November column: the team
-- could not say "this month was zero" at all.
--
-- reported_months is that statement, per report (one project, one stream, one
-- year). One-based, the way the form and a person write a month: 11 is
-- November. The save action adds the month when any box in the stream was
-- filled in — a typed 0 included — and removes it when every box was left
-- blank.
--
-- Backfilled from the figures already stored, so every month that shows today
-- is marked and nothing on the dashboard moves when this runs. The app also
-- still counts any month holding a figure as reported, so a row written
-- straight into the table by SQL does not need to touch this column to appear.
--
-- Idempotent: the column is added once, and the backfill only ever adds months
-- that hold figures to whatever is already marked.

alter table public.project_reports
  add column if not exists reported_months smallint[] not null default '{}'
  constraint project_reports_reported_months_range
  check (reported_months <@ array[1,2,3,4,5,6,7,8,9,10,11,12]::smallint[]);

update public.project_reports as r
set reported_months = (
  select coalesce(array_agg(distinct m order by m), '{}')::smallint[]
  from (
    select unnest(r.reported_months)::int as m
    union
    select g.m
    from generate_series(1, 12) as g(m)
    where exists (
      select 1
      from public.project_report_items as i
      where i.report_id = r.id
        and (
          (to_jsonb(i) ->> format('m%s', lpad(g.m::text, 2, '0')))::numeric <> 0
          or (to_jsonb(i) ->> format('u%s', lpad(g.m::text, 2, '0')))::int <> 0
        )
    )
  ) as months
);
