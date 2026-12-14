import { redirect } from "next/navigation";
import {
  ProjectMonthForm,
  type StreamRow,
  type StreamRows,
} from "@/components/project-month-form";
import { canEditProjectReports, getProfile } from "@/lib/auth";
import {
  getProjects,
  getProjectYears,
  getStreamReports,
  streamKey,
} from "@/lib/project-reports-server";
import {
  MONTH_KEYS,
  MONTH_NAMES,
  PROJECT_CATEGORIES,
  PROJECT_STREAMS,
  UNASSIGNED_CATEGORY,
  UNIT_KEYS,
  streamTracksUnits,
} from "@/lib/types";

export const metadata = { title: "Project monthly report" };

// A figure of zero shows as an empty box, not "0.00". The distinction is the
// same one the dashboard makes: a month nobody has filled in is not a month that
// earned nothing, and pre-filling zeros would turn every unreported row into a
// reported one the moment somebody saved.
// Blank for a month nobody has filed, so the boxes read as not yet entered. A
// month filed as $0 shows its zeros, so reopening it shows what was said — and
// saving it again without touching those boxes keeps it filed.
function cell(value: number, filed: boolean): string {
  return value === 0 && !filed ? "" : String(value);
}

export default async function NewProjectReportPage({
  searchParams,
}: {
  searchParams: Promise<{ year?: string; month?: string; project?: string }>;
}) {
  const [profile, params] = await Promise.all([getProfile(), searchParams]);
  if (!canEditProjectReports(profile.role)) redirect("/dashboard");

  const now = new Date();
  const [knownYears, projects] = await Promise.all([
    getProjectYears(),
    getProjects(),
  ]);
  if (projects.length === 0) redirect("/projects");

  // An unknown project in the URL falls back to the first rather than saving
  // a month against nothing.
  const project =
    projects.find((entry) => entry.id === params.project)?.id ?? projects[0].id;
  // The current year is always offerable even if nothing has been filed for it
  // yet — otherwise January is a dead end until someone edits the database.
  const years = Array.from(
    new Set([now.getFullYear(), ...knownYears])
  ).sort((a, b) => b - a);

  const requestedYear = Number(params.year);
  const year = years.includes(requestedYear) ? requestedYear : years[0];

  const requestedMonth = Number(params.month);
  // Defaults to last month rather than this one: a month is compiled once it is
  // over, so in early July the figure being entered is June's.
  const month =
    Number.isInteger(requestedMonth) && requestedMonth >= 1 && requestedMonth <= 12
      ? requestedMonth
      : now.getMonth() === 0
        ? 12
        : now.getMonth();

  const amountKey = MONTH_KEYS[month - 1];
  const unitKey = UNIT_KEYS[month - 1];

  // Rows come from the chosen year's report where one exists, and from the year
  // before it otherwise — a fresh January should offer last year's properties
  // rather than a blank page, since the portfolio rarely changes overnight.
  const reports = await getStreamReports([project], PROJECT_STREAMS, year);
  const streams = PROJECT_STREAMS.map((stream) => {
    const { current = null, previous = null } =
      reports.get(streamKey(project, stream)) ?? {};
    const source = current?.items.length ? current : previous;
    const carriedForward = !current?.items.length;
    const filed = current?.reported_months.includes(month) ?? false;

    const rows: StreamRow[] = (source?.items ?? []).map((item) => ({
      category: item.category?.trim() || UNASSIGNED_CATEGORY,
      name: item.name,
      // Only the chosen month is loaded, and only from this year's report.
      // A carried-forward row set brings the names, never last year's money.
      amount:
        carriedForward || !current
          ? ""
          : cell(Number(item[amountKey] ?? 0), filed),
      units:
        carriedForward || !current || !streamTracksUnits(stream)
          ? ""
          : cell(Number(item[unitKey] ?? 0), filed),
      // What the row is stored under in *this* year's report, so a rename can
      // move it. A carried-forward row has no such name — it is last year's row
      // offered as a starting point, and this year has never held it — so it is
      // an insert rather than a rename, and saying so here is what stops the
      // action trying to rename a row that is not there.
      original: carriedForward || !current ? "" : item.name,
    }));

    return [stream, rows.length > 0 ? rows : [emptyRow()]] as const;
  });

  const initialRows = Object.fromEntries(streams) as StreamRows;

  // The streams this project files, on the same rule the Projects page uses to
  // decide which cards to draw: either year having rows is enough. A project
  // that files no property management report does not get a property management
  // section it would open by saving — Chroy Changvar Bay has two empty ones in
  // the database from exactly that, and the form is where they came from.
  const reportedStreams = PROJECT_STREAMS.filter((stream) => {
    const entry = reports.get(streamKey(project, stream));
    return (
      (entry?.current?.items.length ?? 0) > 0 ||
      (entry?.previous?.items.length ?? 0) > 0
    );
  });

  return (
    <div className="mx-auto w-full max-w-5xl space-y-8">
      {/* The report form's header: what is being filed above a large title,
          and one sentence saying how the form ends. */}
      <header className="space-y-2">
        <p className="type-eyebrow">
          {projects.find((entry) => entry.id === project)?.label} ·{" "}
          {MONTH_NAMES[month - 1]} {year}
        </p>
        <h1 className="type-title text-balance">Project monthly report</h1>
        <p className="type-subtitle">
          Saving writes this month only — every other month on the report is
          left as it is.
        </p>
      </header>
      {/* Keyed on the period, so changing it remounts the form with that
          month's figures. The rows are useState seeded from initialRows, and
          useState does not re-seed on a re-render — without the key, navigating
          to another month would leave the previous month's figures on screen
          under the new month's heading. */}
      <ProjectMonthForm
        key={`${project}:${year}:${month}`}
        years={years}
        projects={projects}
        initialProject={project}
        initialYear={year}
        initialMonth={month}
        initialRows={initialRows}
        reportedStreams={reportedStreams}
      />
    </div>
  );
}

function emptyRow(): StreamRow {
  return {
    category: PROJECT_CATEGORIES[0],
    name: "",
    amount: "",
    units: "",
    original: "",
  };
}
