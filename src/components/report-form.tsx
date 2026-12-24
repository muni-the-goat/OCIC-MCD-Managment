"use client";

import {
  useActionState,
  useMemo,
  useRef,
  useState,
  useTransition,
} from "react";
import { usePathname, useRouter } from "next/navigation";
import { History, Plus, Trash2 } from "lucide-react";
import {
  finishReport,
  saveReport,
  type ActionState,
} from "@/app/(app)/reports/actions";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { CancelEditButton } from "@/components/cancel-edit-button";
import { ActionButton } from "@/components/ui/action-button";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { FileUploadCard } from "@/components/ui/file-upload-card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  ResponsiveSelect,
  type SelectOptionGroup,
} from "@/components/ui/responsive-select";
import { RichTextEditor } from "@/components/rich-text-editor";
import { SubmitCheckDialog } from "@/components/submit-check-dialog";
import {
  MAX_ATTACHMENT_BYTES,
  uploadAttachmentsFromBrowser,
} from "@/lib/attachments";
import { swapMonthAmounts } from "@/lib/budget-months";
import { FORM_FIELD } from "@/lib/control-styles";
import {
  buildSubmitCheck,
  type FiledPeriod,
  type SubmitCheck,
} from "@/lib/submit-check";
import {
  MONTH_KEYS,
  MONTH_NAMES,
  MONTH_SHORT,
  MONTHLY_SECTIONS,
  type BudgetHistoryReport,
  type BudgetItem,
  type Report,
  type ReportType,
} from "@/lib/types";

interface EditItem {
  name: string;
  amounts: string[]; // length 12, as raw input strings
}
interface EditSection {
  name: string;
  items: EditItem[];
}

// The redesigned pages' surface: white on the ivory page with no ring.
const SURFACE = "rounded-[1.25rem] shadow-none ring-0";

const currency = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
});

function emptyItem(): EditItem {
  return { name: "", amounts: Array(12).fill("") };
}

function num(raw: string): number {
  if (raw === "") return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// Rebuild grouped sections from the flat budget_items rows (order preserved).
function sectionsFromItems(
  items: BudgetItem[],
  includeAmounts = true
): EditSection[] {
  const bySection = new Map<string, EditSection>();
  const order: string[] = [];
  for (const item of items) {
    const key = item.section ?? "";
    if (!bySection.has(key)) {
      bySection.set(key, { name: key, items: [] });
      order.push(key);
    }
    bySection.get(key)!.items.push({
      name: item.name,
      amounts: MONTH_KEYS.map((m) => {
        if (!includeAmounts) return "";
        const v = Number(item[m] ?? 0);
        return v === 0 ? "" : String(v);
      }),
    });
  }
  const result = order.map((k) => bySection.get(k)!);
  return result.length > 0
    ? result
    : [{ name: "", items: [emptyItem()] }];
}

function periodIndex(month: number, year: number) {
  return year * 12 + month;
}

function findPreviousBudget(
  history: BudgetHistoryReport[],
  month: number,
  year: number
) {
  const target = periodIndex(month, year);
  return history
    .filter(
      (entry) =>
        entry.items.length > 0 &&
        periodIndex(entry.period_month, entry.period_year) < target
    )
    .sort(
      (a, b) =>
        periodIndex(b.period_month, b.period_year) -
          periodIndex(a.period_month, a.period_year) ||
        new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime()
    )[0];
}

function historyItemKey(section: string, name: string) {
  return `${section.trim().toLowerCase()}\u0000${name.trim().toLowerCase()}`;
}

// The choice of whose report a new one is. Only a Coordinator
// or an Admin is given it.
export interface SubmitFor {
  selfId: string;
  // Whose earlier budgets and filed months the page has loaded.
  authorId: string;
  // "Myself", then everybody else under their department.
  groups: SelectOptionGroup[];
}

export function ReportForm({
  type,
  report,
  budgetItems,
  budgetHistory = [],
  filedPeriods = [],
  locksOnSubmit = true,
  keepsFiled = false,
  submitFor,
}: {
  type: ReportType;
  report?: Report;
  budgetItems?: BudgetItem[];
  budgetHistory?: BudgetHistoryReport[];
  // Everything this author has already filed, so the check before submitting
  // can say when a month has been used twice.
  filedPeriods?: FiledPeriod[];
  // Whether submitting takes the author's own edit away. False for the roles
  // that keep it, so the dialog does not warn them about something that will
  // not happen to them.
  locksOnSubmit?: boolean;
  // A Coordinator correcting someone else's report. It goes back to submitted
  // whatever is pressed, so there is one way to save and no draft to offer.
  keepsFiled?: boolean;
  submitFor?: SubmitFor;
}) {
  // The files picked so far. useActionState swaps in the action from each
  // render, so the action below reads the current list.
  const [attachmentFiles, setAttachmentFiles] = useState<File[]>([]);
  // The id a new report was saved under on an earlier attempt. If an upload
  // fails after the report was saved, the next press must update that report,
  // not create a second one beside it.
  const [savedReportId, setSavedReportId] = useState<string | null>(null);

  // The person picked, held here as well as in the URL so the menu answers at
  // once. The URL is what makes the page load that person's earlier budgets and
  // filed months; everything already typed stays, because only the page's data
  // changes and not the form.
  const router = useRouter();
  const pathname = usePathname();
  const [loadingAuthor, startLoadingAuthor] = useTransition();
  const [authorId, setAuthorId] = useState(submitFor?.authorId ?? null);
  const onBehalf = submitFor !== undefined && authorId !== submitFor.selfId;
  const onBehalfName = onBehalf
    ? (submitFor.groups
        .flatMap((group) => group.options)
        .find((option) => option.value === authorId)?.label ?? null)
    : null;
  const chooseAuthor = (next: string) => {
    setAuthorId(next);
    const params = new URLSearchParams({ type });
    if (next !== submitFor?.selfId) params.set("for", next);
    startLoadingAuthor(() =>
      router.replace(`${pathname}?${params.toString()}`, { scroll: false })
    );
  };
  // Neither a correction nor a report for someone else can be left as a draft.
  const noDraft = keepsFiled || onBehalf;

  // A save with attachments runs in three steps, and the files never pass
  // through the server action. On Vercel a request to a function is capped at
  // 4.5 MB, so posting a larger file with the form was refused before the app
  // ran at all — the author saw the error page, and nothing was saved. Now:
  //
  //   1. saveReport saves the report as a draft and returns its id
  //   2. the browser uploads each file straight to storage under that id
  //   3. finishReport files the report, if Submit was pressed, and opens it
  //
  // Without files it is the single action it always was.
  const saveWithAttachments = async (
    previous: ActionState,
    formData: FormData
  ): Promise<ActionState> => {
    const files = attachmentFiles;
    if (files.length === 0) {
      const result = await saveReport(previous, formData);
      return result && "savedReportId" in result ? null : result;
    }

    // Refused before anything is saved, so an oversized file costs nothing.
    const oversized = files.find((file) => file.size > MAX_ATTACHMENT_BYTES);
    if (oversized) {
      return {
        error: `"${oversized.name}" is larger than 15 MB. Remove it, or attach a smaller copy.`,
      };
    }

    formData.set("defer_uploads", "1");
    const saved = await saveReport(previous, formData);
    if (!saved || !("savedReportId" in saved)) return saved;
    const reportId = saved.savedReportId;
    setSavedReportId(reportId);

    const uploadError = await uploadAttachmentsFromBrowser(
      reportId,
      files,
      // Each file leaves the list once it is stored, so pressing again after
      // a failure sends only the ones still waiting.
      (done) =>
        setAttachmentFiles((current) =>
          current.filter((file) => file !== done)
        )
    );
    if (uploadError) {
      return {
        error: `${keepsFiled ? "Your changes were saved" : onBehalf ? "The report was submitted" : "Your report was saved as a draft"}, but ${uploadError}. Press the button again to retry — files already attached are kept.`,
      };
    }

    return finishReport(reportId, formData.get("intent") === "submit");
  };

  const [state, formAction, pending] = useActionState<ActionState, FormData>(
    saveWithAttachments,
    null
  );
  // Which of the two submit buttons was pressed, so only that one reports work.
  const [intent, setIntent] = useState<"draft" | "submit" | null>(null);

  // Submitting goes through a confirmation now, so the button that files the
  // report is no longer the button that was pressed. requestSubmit() with an
  // explicit submitter is what keeps `intent=submit` in the FormData; a plain
  // submit() would drop it and file every report as a draft.
  const formRef = useRef<HTMLFormElement>(null);
  const submitterRef = useRef<HTMLButtonElement>(null);

  const now = new Date();
  const content = report?.content ?? {};
  // New budget reports are monthly-only. Existing annual reports keep their
  // legacy layout when edited so historical data remains maintainable.
  const budgetPeriod = report?.budget_period ?? "monthly";
  const initialBudgetMonth = report?.period_month ?? now.getMonth() + 1;
  const initialBudgetYear = report?.period_year ?? now.getFullYear();
  const initialHistory = report
    ? undefined
    : findPreviousBudget(
        budgetHistory,
        initialBudgetMonth,
        initialBudgetYear
      );
  const [budgetMonth, setBudgetMonth] = useState(initialBudgetMonth);
  const [budgetYear, setBudgetYear] = useState(initialBudgetYear);
  const isMonthlyBudget = type === "budget" && budgetPeriod === "monthly";

  const [sections, setSections] = useState<EditSection[]>(() =>
    report
      ? sectionsFromItems(budgetItems ?? [])
      : sectionsFromItems(initialHistory?.items ?? [], false)
  );
  const [structureDirty, setStructureDirty] = useState(false);
  const [loadedHistoryId, setLoadedHistoryId] = useState<string | null>(
    initialHistory?.id ?? null
  );
  const historySource = useMemo(
    () => findPreviousBudget(budgetHistory, budgetMonth, budgetYear),
    [budgetHistory, budgetMonth, budgetYear]
  );
  const loadedHistory = budgetHistory.find(
    (entry) => entry.id === loadedHistoryId
  );
  const historicalAmounts = useMemo(() => {
    const values = new Map<string, number>();
    if (!loadedHistory) return values;
    const monthKey = MONTH_KEYS[loadedHistory.period_month - 1];
    for (const item of loadedHistory.items) {
      values.set(
        historyItemKey(item.section, item.name),
        Number(item[monthKey] ?? 0)
      );
    }
    return values;
  }, [loadedHistory]);

  // Per-month grand totals + overall total.
  const monthTotals = useMemo(() => {
    const totals = Array(12).fill(0);
    for (const section of sections) {
      for (const item of section.items) {
        for (let i = 0; i < 12; i++) totals[i] += num(item.amounts[i]);
      }
    }
    return totals;
  }, [sections]);
  const grandTotal = monthTotals.reduce((a, b) => a + b, 0);

  const sectionMonthTotals = (section: EditSection) => {
    const totals = Array(12).fill(0);
    for (const item of section.items) {
      for (let i = 0; i < 12; i++) totals[i] += num(item.amounts[i]);
    }
    return totals;
  };

  // Serialized payload for the server action.
  const budgetPayload = JSON.stringify(
    sections.map((section) => ({
      name: section.name,
      items: section.items.map((item) => ({
        name: item.name,
        amounts: item.amounts.map(num),
      })),
    }))
  );

  const updateSection = (si: number, patch: Partial<EditSection>) => {
    setStructureDirty(true);
    setSections((prev) =>
      prev.map((s, i) => (i === si ? { ...s, ...patch } : s))
    );
  };

  const updateItem = (si: number, ii: number, patch: Partial<EditItem>) => {
    setStructureDirty(true);
    setSections((prev) =>
      prev.map((s, i) =>
        i === si
          ? {
              ...s,
              items: s.items.map((it, j) =>
                j === ii ? { ...it, ...patch } : it
              ),
            }
          : s
      )
    );
  };

  const setAmount = (si: number, ii: number, mi: number, value: string) => {
    setStructureDirty(true);
    setSections((prev) =>
      prev.map((s, i) =>
        i === si
          ? {
              ...s,
              items: s.items.map((it, j) =>
                j === ii
                  ? {
                      ...it,
                      amounts: it.amounts.map((a, k) => (k === mi ? value : a)),
                    }
                  : it
              ),
            }
          : s
      )
    );
  };

  const applyHistory = (source?: BudgetHistoryReport) => {
    setSections(sectionsFromItems(source?.items ?? [], false));
    setLoadedHistoryId(source?.id ?? null);
    setStructureDirty(false);
  };

  // Another person's earlier budgets have arrived. An untouched form takes up
  // their sections; one somebody has started typing in is left alone, and the
  // form offers the earlier structure instead.
  const [historyOwner, setHistoryOwner] = useState(submitFor?.authorId);
  if (submitFor && submitFor.authorId !== historyOwner) {
    setHistoryOwner(submitFor.authorId);
    if (!report && !structureDirty) {
      applyHistory(findPreviousBudget(budgetHistory, budgetMonth, budgetYear));
    }
  }

  // Takes a monthly budget report's figures with it when the month changes.
  // Without this the inputs redraw against an empty column and the next save
  // writes zero over both months — see src/lib/budget-months.ts for the report
  // that lost its figures that way.
  const moveFiguresToMonth = (from: number, to: number) => {
    setSections((prev) =>
      prev.map((section) => ({
        ...section,
        items: section.items.map((item) => ({
          ...item,
          amounts: swapMonthAmounts(item.amounts, from, to),
        })),
      }))
    );
  };

  const changeBudgetPeriod = (month: number, year: number) => {
    if (!report && !structureDirty) {
      applyHistory(findPreviousBudget(budgetHistory, month, year));
    }
  };

  // Read at the moment Submit is pressed. The activity report's month picker is
  // uncontrolled and the budget's is not, so going through the form rather than
  // through state is the one way to get what is on screen for both.
  const summarise = (): SubmitCheck => {
    const data = formRef.current
      ? new FormData(formRef.current)
      : new FormData();
    const month = Number(data.get("period_month")) || 1;
    const year = Number(data.get("period_year")) || now.getFullYear();

    return buildSubmitCheck({
      type,
      budgetPeriod: type === "budget" ? budgetPeriod : "annual",
      month,
      year,
      title: String(data.get("title") ?? ""),
      // A monthly budget report files one month's figure. An annual one carries
      // all twelve, and an activity report carries none.
      monthTotal:
        type !== "budget"
          ? null
          : budgetPeriod === "monthly"
            ? (monthTotals[month - 1] ?? 0)
            : grandTotal,
      filed: filedPeriods,
      currentReportId: report?.id ?? null,
      locked: locksOnSubmit,
    });
  };

  return (
    <form action={formAction} ref={formRef} className="space-y-6">
      <input type="hidden" name="type" value={type} />
      <input
        type="hidden"
        name="budget_period"
        value={type === "budget" ? budgetPeriod : "annual"}
      />
      {report || savedReportId ? (
        <input
          type="hidden"
          name="report_id"
          value={report?.id ?? savedReportId ?? ""}
        />
      ) : null}
      {type === "budget" ? (
        <input type="hidden" name="budget_sections" value={budgetPayload} />
      ) : null}

      {state?.error ? (
        <Alert variant="destructive">
          <AlertDescription>{state.error}</AlertDescription>
        </Alert>
      ) : null}

      {keepsFiled ? (
        <Alert>
          <AlertDescription>
            You are editing someone else&apos;s report. It stays theirs, and
            saving puts it back to submitted, waiting for review.
          </AlertDescription>
        </Alert>
      ) : report &&
        (report.status === "submitted" || report.status === "reviewed") ? (
        <Alert>
          <AlertDescription>
            Editing this {report.status} report removes its current review
            status. Submit the updated report for review again when your
            changes are ready.
          </AlertDescription>
        </Alert>
      ) : null}

      <Card className={`max-w-3xl ${SURFACE}`}>
        <CardHeader>
          {/* "Details", not the report type: the page title above already
              names the type, and the card said it a second time. */}
          <CardTitle className="type-headline">Details</CardTitle>
          <CardDescription className="type-callout">
            {type === "budget"
              ? budgetPeriod === "monthly"
                ? "Record actual expenses for one month. This report will be reviewed independently."
                : "Record actual expenses for the full fiscal year in the Jan–Dec grid."
              : keepsFiled
                ? "Correct the report, then save your changes."
                : onBehalf
                  ? "Fill in the report, then submit it for review."
                  : report
                    ? "Update the report, then save it as a draft or submit it for review."
                    : "Fill in the report, then save it as a draft or submit it for review."}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {submitFor ? (
            <div className="space-y-2">
              <Label htmlFor="submit_for">Who is this report for?</Label>
              <ResponsiveSelect
                id="submit_for"
                className={`w-full ${FORM_FIELD}`}
                value={authorId ?? submitFor.selfId}
                onValueChange={chooseAuthor}
                // Once saved, the report belongs to whoever it was saved for.
                disabled={pending || savedReportId !== null}
                options={submitFor.groups}
              />
              <input
                type="hidden"
                name="author_id"
                value={authorId ?? submitFor.selfId}
              />
              {onBehalf ? (
                <p className="type-callout text-muted-foreground">
                  The report will belong to {onBehalfName} and count towards
                  their department. It will also show that you submitted it. A
                  report for someone else cannot be saved as a draft.
                </p>
              ) : null}
            </div>
          ) : null}
          <div className="space-y-2">
            <Label htmlFor="title">Title</Label>
            <Input
              id="title"
              name="title"
              className={FORM_FIELD}
              required
              maxLength={200}
              defaultValue={report?.title ?? ""}
              placeholder={
                type === "budget"
                  ? "e.g. Digital Marketing — Actual Expense"
                  : "e.g. Operations monthly activity report"
              }
            />
          </div>
          {type === "budget" && budgetPeriod === "annual" ? (
            <div className="space-y-2">
              <Label htmlFor="period_year">Fiscal year</Label>
              <Input
                id="period_year"
                name="period_year"
                type="number"
                min={2000}
                max={2100}
                required
                className={`max-w-40 ${FORM_FIELD}`}
                defaultValue={report?.period_year ?? now.getFullYear()}
              />
              {/* Budget reports span the whole year; month is not used. */}
              <input type="hidden" name="period_month" value="1" />
            </div>
          ) : type === "budget" ? (
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="budget_period_month">Budget month</Label>
                <ResponsiveSelect
                  id="budget_period_month"
                  name="period_month"
                  className={`w-full ${FORM_FIELD}`}
                  value={String(budgetMonth)}
                  onValueChange={(value) => {
                    const month = Number(value);
                    // Before setBudgetMonth, so the move reads the month being
                    // left rather than the one being arrived at.
                    if (isMonthlyBudget) moveFiguresToMonth(budgetMonth, month);
                    setBudgetMonth(month);
                    changeBudgetPeriod(month, budgetYear);
                  }}
                  options={MONTH_NAMES.map((name, i) => ({
                    value: String(i + 1),
                    label: name,
                  }))}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="period_year">Budget year</Label>
                <Input
                  id="period_year"
                  className={FORM_FIELD}
                  name="period_year"
                  type="number"
                  min={2000}
                  max={2100}
                  required
                  value={budgetYear || ""}
                  onChange={(event) => {
                    const year = Number(event.target.value);
                    setBudgetYear(year);
                    changeBudgetPeriod(budgetMonth, year);
                  }}
                />
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="activity_period_month">Period month</Label>
                <ResponsiveSelect
                  id="activity_period_month"
                  name="period_month"
                  className={`w-full ${FORM_FIELD}`}
                  defaultValue={String(report?.period_month ?? now.getMonth() + 1)}
                  options={MONTH_NAMES.map((name, i) => ({
                    value: String(i + 1),
                    label: name,
                  }))}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="period_year">Period year</Label>
                <Input
                  id="period_year"
                  className={FORM_FIELD}
                  name="period_year"
                  type="number"
                  min={2000}
                  max={2100}
                  required
                  defaultValue={report?.period_year ?? now.getFullYear()}
                />
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {type === "monthly" ? (
        <Card className={`max-w-3xl ${SURFACE}`}>
          <CardHeader>
            <CardTitle className="type-headline">Report sections</CardTitle>
          </CardHeader>
          <CardContent className="space-y-8">
            {MONTHLY_SECTIONS.map(({ key, label, placeholder }) => (
              <div key={key} className="space-y-2.5">
                {/* The section names are the outline of the report, so they
                    read as headings, not as field labels. Summary is the one
                    the submit check insists on, and says so up front rather
                    than only in its placeholder. */}
                <Label
                  htmlFor={key}
                  className="type-headline flex items-center gap-2"
                >
                  {label}
                  {key === "summary" ? (
                    <span className="type-caption rounded-full bg-primary/10 px-2 py-0.5 font-semibold text-primary">
                      Required
                    </span>
                  ) : null}
                </Label>
                <RichTextEditor
                  id={key}
                  name={key}
                  placeholder={placeholder}
                  defaultValue={content[key]}
                />
              </div>
            ))}
          </CardContent>
        </Card>
      ) : (
        <Card className={SURFACE}>
          <CardHeader>
            <CardTitle className="type-headline">
              {isMonthlyBudget
                ? `${MONTH_NAMES[budgetMonth - 1]} expenses`
                : "Monthly expenses"}
            </CardTitle>
            <CardDescription className="type-callout">
              Group line items into sections (e.g. Social Media Ads, Google
              Ads).{" "}
              {isMonthlyBudget
                ? `Enter each item's actual spend for ${MONTH_NAMES[budgetMonth - 1]}.`
                : "Enter each item's spend per month."}{" "}
              Grand total:{" "}
              <span className="font-semibold text-foreground">
                {currency.format(
                  isMonthlyBudget ? monthTotals[budgetMonth - 1] : grandTotal
                )}
              </span>
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            {isMonthlyBudget && !report ? (
              historySource ? (
                loadedHistoryId === historySource.id ? (
                  <div className="flex gap-3 rounded-lg border bg-muted/30 p-3 text-sm">
                    <History
                      className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <div>
                      <p className="font-medium">
                        Previous structure loaded from{" "}
                        {MONTH_NAMES[historySource.period_month - 1]}{" "}
                        {historySource.period_year}
                      </p>
                      <p className="text-muted-foreground">
                        Section and item names were reused for consistency.
                        Previous amounts are shown for reference but were not
                        copied into this report.
                      </p>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/30 p-3 text-sm">
                    <div className="flex gap-3">
                      <History
                        className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                        aria-hidden="true"
                      />
                      <div>
                        <p className="font-medium">
                          A previous structure is available from{" "}
                          {MONTH_NAMES[historySource.period_month - 1]}{" "}
                          {historySource.period_year}
                        </p>
                        <p className="text-muted-foreground">
                          Replacing the structure clears the current line items
                          and amounts.
                        </p>
                      </div>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => applyHistory(historySource)}
                    >
                      Use previous structure
                    </Button>
                  </div>
                )
              ) : (
                <p className="rounded-lg border border-dashed p-3 text-sm text-muted-foreground">
                  No earlier monthly budget was found. Add the first section
                  and line items for this reporting period.
                </p>
              )
            ) : null}
            {sections.map((section, si) => {
              const subtotals = sectionMonthTotals(section);
              const sectionTotal = subtotals.reduce((a, b) => a + b, 0);
              return (
                <div key={si} className="overflow-hidden rounded-2xl border">
                  {/* The name takes the full width on a phone, with the
                      subtotal and the remove button on the line under it;
                      side by side from sm up. */}
                  <div className="flex flex-wrap items-center gap-2 border-b bg-muted/40 p-3">
                    <Input
                      aria-label="Section name"
                      className={`w-full font-medium sm:max-w-xs ${FORM_FIELD}`}
                      placeholder="Section, e.g. Social media ads"
                      value={section.name}
                      onChange={(e) =>
                        updateSection(si, { name: e.target.value })
                      }
                    />
                    <span className="ml-auto text-sm text-muted-foreground">
                      Subtotal:{" "}
                      <span className="font-semibold text-foreground">
                        {currency.format(
                          isMonthlyBudget
                            ? subtotals[budgetMonth - 1]
                            : sectionTotal
                        )}
                      </span>
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      aria-label="Remove section"
                      disabled={sections.length === 1}
                      onClick={() => {
                        setStructureDirty(true);
                        setSections((prev) =>
                          prev.filter((_, i) => i !== si)
                        );
                      }}
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                  {isMonthlyBudget ? (
                    // One month's figures: a list, not a table. A table put the
                    // item and its amount side by side at every width, which on
                    // a phone left each about the width of a thumb. Here they
                    // share a row from sm up and stack below it — the name
                    // across the full width, then the amount and its remove
                    // button underneath.
                    <div>
                      <div className="hidden grid-cols-[1fr_12rem_2.75rem] gap-2 border-b px-3 py-2 text-sm font-medium text-muted-foreground sm:grid">
                        <span>Line item</span>
                        <span className="text-right">Actual amount</span>
                        <span />
                      </div>
                      {section.items.map((item, ii) => {
                        const historicalAmount = loadedHistory
                          ? historicalAmounts.get(
                              historyItemKey(section.name, item.name)
                            )
                          : undefined;
                        return (
                          <div
                            key={ii}
                            className="grid grid-cols-[1fr_2.75rem] items-center gap-2 px-3 py-3 sm:grid-cols-[1fr_12rem_2.75rem] [&+div]:border-t"
                          >
                            <div className="col-span-2 sm:col-span-1">
                              <Input
                                aria-label="Item name"
                                placeholder="Item, e.g. Facebook ads"
                                className={FORM_FIELD}
                                value={item.name}
                                onChange={(e) =>
                                  updateItem(si, ii, { name: e.target.value })
                                }
                              />
                              {historicalAmount !== undefined &&
                              loadedHistory ? (
                                <p className="type-caption px-1 pt-1.5 text-muted-foreground">
                                  Previous{" "}
                                  {MONTH_SHORT[loadedHistory.period_month - 1]}{" "}
                                  {loadedHistory.period_year}:{" "}
                                  {currency.format(historicalAmount)}
                                </p>
                              ) : null}
                            </div>
                            <div className="relative">
                              <span
                                aria-hidden
                                className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-muted-foreground"
                              >
                                $
                              </span>
                              {/* inputMode brings up the number pad with a
                                  decimal point on a phone, rather than the
                                  full keyboard type="number" alone can. */}
                              <Input
                                aria-label={`${MONTH_NAMES[budgetMonth - 1]} amount`}
                                type="number"
                                inputMode="decimal"
                                min={0}
                                step="0.01"
                                placeholder="0.00"
                                className={`pl-7 text-right tabular-nums ${FORM_FIELD}`}
                                value={item.amounts[budgetMonth - 1]}
                                onChange={(e) =>
                                  setAmount(
                                    si,
                                    ii,
                                    budgetMonth - 1,
                                    e.target.value
                                  )
                                }
                              />
                            </div>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              aria-label="Remove line item"
                              className="size-11 rounded-full text-muted-foreground"
                              disabled={section.items.length === 1}
                              onClick={() => {
                                setStructureDirty(true);
                                updateSection(si, {
                                  items: section.items.filter(
                                    (_, j) => j !== ii
                                  ),
                                });
                              }}
                            >
                              <Trash2 className="size-4" />
                            </Button>
                          </div>
                        );
                      })}
                      <div className="flex items-center justify-between gap-3 border-t bg-muted/40 px-3 py-3 font-medium">
                        <span>Subtotal</span>
                        <span className="tabular-nums sm:pr-[3.25rem]">
                          {currency.format(subtotals[budgetMonth - 1])}
                        </span>
                      </div>
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full border-collapse text-sm">
                        <thead>
                          <tr className="border-b text-muted-foreground">
                            <th className="sticky left-0 z-10 min-w-44 bg-card p-2 text-left font-medium">
                              Line item
                            </th>
                            {isMonthlyBudget ? (
                              <th className="min-w-36 p-2 text-right font-medium">
                                Actual amount
                              </th>
                            ) : (
                              <>
                                {MONTH_SHORT.map((m) => (
                                  <th
                                    key={m}
                                    className="min-w-20 p-2 text-right font-medium"
                                  >
                                    {m}
                                  </th>
                                ))}
                                <th className="min-w-24 p-2 text-right font-medium">
                                  Total
                                </th>
                              </>
                            )}
                            <th className="w-10 p-2" />
                          </tr>
                        </thead>
                        <tbody>
                          {section.items.map((item, ii) => {
                            const rowTotal = item.amounts.reduce(
                              (a, b) => a + num(b),
                              0
                            );
                            const historicalAmount = loadedHistory
                              ? historicalAmounts.get(
                                  historyItemKey(section.name, item.name)
                                )
                              : undefined;
                            return (
                              <tr key={ii} className="border-b last:border-0">
                                <td className="sticky left-0 z-10 bg-card p-1">
                                  <Input
                                    aria-label="Item name"
                                    className="min-w-40"
                                    placeholder="e.g. Facebook"
                                    value={item.name}
                                    onChange={(e) =>
                                      updateItem(si, ii, { name: e.target.value })
                                    }
                                  />
                                  {historicalAmount !== undefined &&
                                  loadedHistory ? (
                                    <p className="px-2 pb-1 pt-0.5 text-xs text-muted-foreground">
                                      Previous{" "}
                                      {MONTH_SHORT[
                                        loadedHistory.period_month - 1
                                      ]}{" "}
                                      {loadedHistory.period_year}:{" "}
                                      {currency.format(
                                        historicalAmount
                                      )}
                                    </p>
                                  ) : null}
                                </td>
                                {(isMonthlyBudget
                                  ? [item.amounts[budgetMonth - 1]]
                                  : item.amounts
                                ).map((amount, visibleIndex) => {
                                  const monthIndex = isMonthlyBudget
                                    ? budgetMonth - 1
                                    : visibleIndex;
                                  return (
                                    <td key={monthIndex} className="p-1">
                                      <Input
                                        aria-label={`${MONTH_SHORT[monthIndex]} amount`}
                                        type="number"
                                        min={0}
                                        step="0.01"
                                        className={
                                          isMonthlyBudget
                                            ? "ml-auto w-full max-w-48 text-right"
                                            : "w-20 text-right"
                                        }
                                        placeholder="0"
                                        value={amount}
                                        onChange={(e) =>
                                          setAmount(
                                            si,
                                            ii,
                                            monthIndex,
                                            e.target.value
                                          )
                                        }
                                      />
                                    </td>
                                  );
                                })}
                                {!isMonthlyBudget ? (
                                  <td className="p-2 text-right font-medium tabular-nums">
                                    {currency.format(rowTotal)}
                                  </td>
                                ) : null}
                                <td className="p-1 text-center">
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon"
                                    aria-label="Remove line item"
                                    disabled={section.items.length === 1}
                                    onClick={() => {
                                      setStructureDirty(true);
                                      updateSection(si, {
                                        items: section.items.filter(
                                          (_, j) => j !== ii
                                        ),
                                      });
                                    }}
                                  >
                                    <Trash2 className="size-4" />
                                  </Button>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                        <tfoot>
                          <tr className="border-t bg-muted/40 font-medium">
                            <td className="sticky left-0 z-10 bg-muted/40 p-2">
                              Subtotal
                            </td>
                            {isMonthlyBudget ? (
                              <td className="p-2 text-right tabular-nums">
                                {currency.format(subtotals[budgetMonth - 1])}
                              </td>
                            ) : (
                              <>
                                {subtotals.map((t, mi) => (
                                  <td
                                    key={mi}
                                    className="p-2 text-right tabular-nums"
                                  >
                                    {t ? currency.format(t) : "—"}
                                  </td>
                                ))}
                                <td className="p-2 text-right tabular-nums">
                                  {currency.format(sectionTotal)}
                                </td>
                              </>
                            )}
                            <td />
                          </tr>
                        </tfoot>
                      </table>
                    </div>
                  )}
                  <div className="p-3">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-9 gap-2 rounded-full px-3.5"
                      onClick={() => {
                        setStructureDirty(true);
                        updateSection(si, {
                          items: [...section.items, emptyItem()],
                        });
                      }}
                    >
                      <Plus className="size-4" />
                      Add line item
                    </Button>
                  </div>
                </div>
              );
            })}

            <div className="flex flex-wrap items-center justify-between gap-3">
              <Button
                type="button"
                variant="outline"
                className="h-10 gap-2 rounded-full px-4"
                onClick={() => {
                  setStructureDirty(true);
                  setSections((prev) => [
                    ...prev,
                    { name: "", items: [emptyItem()] },
                  ]);
                }}
              >
                <Plus className="size-4" />
                Add section
              </Button>
              <p className="text-sm">
                Grand total:{" "}
                <span className="text-lg font-semibold">
                  {currency.format(
                    isMonthlyBudget ? monthTotals[budgetMonth - 1] : grandTotal
                  )}
                </span>
              </p>
            </div>
          </CardContent>
        </Card>
      )}

      <Card className={`max-w-3xl ${SURFACE}`}>
        <CardHeader>
          <CardTitle className="type-headline">Attachments</CardTitle>
          <CardDescription className="type-callout">
            Optional supporting files (Excel, PDF, images…), up to 15 MB each.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {/* No name: the files are not part of the form's POST. The action
              above uploads them from the browser — see saveWithAttachments. */}
          <FileUploadCard
            files={attachmentFiles}
            onFilesChange={setAttachmentFiles}
            maxSizeMb={15}
            hint="Excel, PDF, images and documents."
          />
        </CardContent>
      </Card>

      {/* Two submits, one `pending`. Without recording which was pressed, the
          spinner would appear on both and the form would claim to be saving a
          draft and submitting for review at the same moment. */}
      {/* Pinned to the bottom of the screen on a long form, so Save and Submit
          are always one move away rather than a scroll past every section.
          A frosted bar, not an opaque one: the form stays visible under it.
          Above the phone's tab bar, which is fixed in the same place. The
          buttons are the page's pill size; the dialogs they open portal out,
          so none of this reaches the buttons inside them. */}
      <div className="sticky bottom-[calc(var(--tab-bar-height)+env(safe-area-inset-bottom)+0.75rem)] z-10 flex max-w-3xl items-center gap-2 rounded-full sm:gap-3 bg-background/75 p-2 shadow-[0_8px_30px_rgba(0,0,0,0.08)] ring-1 ring-foreground/[0.06] backdrop-blur-xl backdrop-saturate-150 md:bottom-6 [&_[data-slot=button]]:h-11 [&_[data-slot=button]]:rounded-full [&_[data-slot=button]]:px-4 [&_[data-slot=button]]:text-[0.9375rem] [&_[data-slot=button]]:font-semibold sm:[&_[data-slot=button]]:px-5 max-sm:[&>[data-slot=button]:not([data-variant=ghost])]:flex-1">
        {noDraft ? null : (
          <ActionButton
            type="submit"
            name="intent"
            value="draft"
            variant="outline"
            pending={pending && intent === "draft"}
            pendingLabel="Saving…"
            disabled={pending}
            onClick={() => setIntent("draft")}
          >
            Save draft
          </ActionButton>
        )}
        {/* The real submitter, never pressed by hand. It stays inside the form
            so requestSubmit() can name it and its intent survives. */}
        <button
          ref={submitterRef}
          type="submit"
          name="intent"
          value="submit"
          hidden
          tabIndex={-1}
          aria-hidden
        />
        <SubmitCheckDialog
          summarise={summarise}
          correcting={keepsFiled}
          forName={onBehalfName}
          pending={pending && intent === "submit"}
          // Not until the chosen person's filed months are here: the check this
          // opens compares against them.
          disabled={pending || loadingAuthor}
          onConfirm={() => {
            setIntent("submit");
            formRef.current?.requestSubmit(submitterRef.current ?? undefined);
          }}
        />
        {/* Back to the report being edited, or to the list for one that does
            not exist yet. Quiet, and last, so it never competes with the two
            actions that actually file something. */}
        <CancelEditButton
          href={report ? `/reports/${report.id}` : "/reports"}
          disabled={pending}
        />
      </div>
    </form>
  );
}
