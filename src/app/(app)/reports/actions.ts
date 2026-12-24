"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import {
  canBeSubmittedFor,
  canEditAnyReport,
  canManageAnyReport,
  canMarkReviewed,
  canRejectReport,
  canSubmitForOthers,
  editKeepsReportFiled,
  getProfile,
} from "@/lib/auth";
import {
  isRichTextEmpty,
  normalizeRichText,
  type RichValue,
} from "@/lib/rich-text";
import { createClient } from "@/lib/supabase/server";
import { MAX_ATTACHMENT_BYTES, storageSafeName } from "@/lib/attachments";
import { MONTHLY_SECTIONS, type BudgetPeriod } from "@/lib/types";

export type ActionState = { error: string } | null;

// What saveReport answers when the browser is uploading the attachments itself:
// the report is saved as a draft, and this is the id to upload them into.
export type SaveReportState = ActionState | { savedReportId: string };

// What one section of a monthly activity report arrives as.
//
// The editor posts its document as JSON. Anything else — a form left open in a
// tab since before the editor existed, or a request made by hand — is taken as
// plain text rather than refused, because prose is a perfectly valid thing for
// the field to hold and normalizeRichText stores it as such.
function sectionValue(raw: FormDataEntryValue | null): unknown {
  const value = String(raw ?? "").trim();
  if (value === "" || !value.startsWith("{")) return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

const amount = z.coerce.number().min(0).max(999_999_999).catch(0);

const budgetItemSchema = z.object({
  name: z.string().trim().max(200),
  amounts: z.array(amount).length(12),
});

const budgetSectionSchema = z.object({
  name: z.string().trim().max(200),
  items: z.array(budgetItemSchema).max(200),
});

const MONTH_COLS = [
  "m01",
  "m02",
  "m03",
  "m04",
  "m05",
  "m06",
  "m07",
  "m08",
  "m09",
  "m10",
  "m11",
  "m12",
] as const;

// Flatten sections → budget_items rows; drop fully-empty rows.
function budgetRows(
  sections: z.infer<typeof budgetSectionSchema>[],
  reportId: string,
  budgetPeriod: BudgetPeriod,
  periodMonth: number
) {
  const rows: Record<string, unknown>[] = [];
  let order = 0;
  for (const section of sections) {
    for (const item of section.items) {
      const hasValue =
        item.name.trim() !== "" || item.amounts.some((a) => a > 0);
      if (!hasValue) continue;
      const monthly: Record<string, number> = {};
      MONTH_COLS.forEach((col, i) => {
        monthly[col] =
          budgetPeriod === "annual" || i === periodMonth - 1
            ? item.amounts[i]
            : 0;
      });
      rows.push({
        report_id: reportId,
        section: section.name.trim(),
        name: item.name.trim(),
        sort_order: order++,
        ...monthly,
      });
    }
  }
  return rows;
}


const reportSchema = z.object({
  type: z.enum(["budget", "monthly"]),
  budget_period: z.enum(["annual", "monthly"]),
  title: z.string().trim().min(1, "Title is required").max(200),
  period_month: z.coerce.number().int().min(1).max(12),
  period_year: z.coerce.number().int().min(2000).max(2100),
});

async function uploadAttachments(
  supabase: Awaited<ReturnType<typeof createClient>>,
  reportId: string,
  userId: string,
  files: File[]
): Promise<string | null> {
  for (const file of files) {
    if (!(file instanceof File) || file.size === 0) continue;
    if (file.size > MAX_ATTACHMENT_BYTES) {
      return `"${file.name}" is larger than 15 MB`;
    }
    const safeName = storageSafeName(file.name);
    const path = `${reportId}/${crypto.randomUUID()}-${safeName}`;

    const { error: uploadError } = await supabase.storage
      .from("attachments")
      .upload(path, file, { contentType: file.type || undefined });
    if (uploadError) return `Upload failed for "${file.name}": ${uploadError.message}`;

    const { error: rowError } = await supabase.from("report_attachments").insert({
      report_id: reportId,
      file_name: file.name,
      storage_path: path,
      uploaded_by: userId,
    });
    if (rowError) {
      await supabase.storage.from("attachments").remove([path]);
      return `Could not record attachment "${file.name}": ${rowError.message}`;
    }
  }
  return null;
}

export async function saveReport(
  _prev: SaveReportState,
  formData: FormData
): Promise<SaveReportState> {
  const profile = await getProfile();
  const supabase = await createClient();
  // Set by the form when it has files to attach. It then uploads them from the
  // browser straight to storage, because on Vercel a request to a function is
  // capped at 4.5 MB — any file bigger than that, posted through this action,
  // was refused before the action ever ran, and the author was shown the error
  // page with their report lost. This action saves the report as a draft and
  // hands back its id; finishReport() files it once the uploads are in.
  const deferUploads = formData.get("defer_uploads") === "1";

  const parsed = reportSchema.safeParse({
    type: formData.get("type"),
    budget_period: formData.get("budget_period"),
    title: formData.get("title"),
    period_month: formData.get("period_month"),
    period_year: formData.get("period_year"),
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Invalid input" };
  }

  let intent: "draft" | "submitted" =
    formData.get("intent") === "submit" ? "submitted" : "draft";
  // A Coordinator writing someone else's report, whether correcting one or
  // submitting a new one for them. It is filed throughout and never a draft:
  // see editKeepsReportFiled().
  let keepsFiled = false;
  const reportId = String(formData.get("report_id") ?? "") || null;

  if (
    !reportId &&
    parsed.data.type === "budget" &&
    parsed.data.budget_period !== "monthly"
  ) {
    return { error: "New budget reports must use a monthly reporting period" };
  }

  if (reportId) {
    const { data: existing, error } = await supabase
      .from("reports")
      .select("id, author_id, type, budget_period")
      .eq("id", reportId)
      .maybeSingle();
    if (error) return { error: error.message };
    if (!existing) return { error: "This report can no longer be edited" };
    const isAuthor = existing.author_id === profile.id;
    if (!isAuthor && !canEditAnyReport(profile.role)) {
      return { error: "You do not have permission to edit this report" };
    }
    keepsFiled = editKeepsReportFiled(profile.role, isAuthor);
    if (keepsFiled) intent = "submitted";
    if (existing.type !== parsed.data.type) {
      return { error: "The report type does not match the saved report" };
    }
    if (
      existing.type === "budget" &&
      existing.budget_period !== parsed.data.budget_period
    ) {
      return {
        error: "An existing budget report's period type cannot be changed",
      };
    }
  }

  // Whose name a new report goes under. The form only offers a choice to a
  // Coordinator or an Admin; anyone else naming another person is refused here, and again by
  // the "reports: insert for someone else" policy.
  let authorId = profile.id;
  if (!reportId) {
    const requested = String(formData.get("author_id") ?? "") || profile.id;
    if (requested !== profile.id) {
      if (!canSubmitForOthers(profile.role)) {
        return {
          error: "You do not have permission to submit a report for someone else",
        };
      }
      if (!z.string().uuid().safeParse(requested).success) {
        return { error: "Choose who this report is for" };
      }
      const { data: person, error } = await supabase
        .from("profiles")
        .select("id, role, department")
        .eq("id", requested)
        .maybeSingle();
      if (error) return { error: error.message };
      if (!person || !canBeSubmittedFor(person)) {
        return { error: "A report cannot be submitted for this person" };
      }
      authorId = requested;
      // Never a draft: a Coordinator cannot see someone else's, so they could
      // not come back to it. An Admin could, and follows the same rule.
      keepsFiled = true;
      intent = "submitted";
    }
  }

  // Multiple monthly budgets per author/month/year are allowed (migration
  // 0016 removed the one-per-period rule), so there is no duplicate check here.

  // Type-specific content
  let content: Record<string, unknown> = {};
  let budgetSections: z.infer<typeof budgetSectionSchema>[] = [];

  if (parsed.data.type === "monthly") {
    // Rebuilt from the allowlist in src/lib/rich-text.ts rather than stored as
    // it arrives. The editor's schema already constrains what an author can
    // type, but that runs in their browser and this action accepts a POST from
    // anywhere — so this is the check that actually decides what gets written.
    content = Object.fromEntries(
      MONTHLY_SECTIONS.map(({ key }) => [
        key,
        normalizeRichText(sectionValue(formData.get(key))),
      ])
    );
    // Asked of the words rather than the value. A section the author cleared
    // still posts a document holding one empty paragraph, and testing that for
    // truthiness would wave an empty report through.
    if (
      intent === "submitted" &&
      isRichTextEmpty(content.summary as RichValue)
    ) {
      return { error: "A summary is required before submitting" };
    }
  } else {
    let rawSections: unknown;
    try {
      rawSections = JSON.parse(String(formData.get("budget_sections") ?? "[]"));
    } catch {
      return { error: "Budget data is malformed" };
    }
    const sectionsParsed = z
      .array(budgetSectionSchema)
      .max(50)
      .safeParse(rawSections);
    if (!sectionsParsed.success) {
      return { error: "Check the budget — amounts must be numbers ≥ 0" };
    }
    budgetSections = sectionsParsed.data;
    if (
      intent === "submitted" &&
      budgetRows(
        budgetSections,
        "x",
        parsed.data.budget_period,
        parsed.data.period_month
      ).length === 0
    ) {
      return { error: "Add at least one line item before submitting" };
    }
  }

  let id = reportId;

  if (id) {
    // Keep the report editable while replacing its child rows and uploading
    // attachments. Moving it to submitted first would make can_edit_report()
    // false and cause the child writes to be rejected by RLS.
    //
    // keepsFiled is the exception, and the reverse of it: that editor may write
    // to a filed report and cannot see someone else's draft.
    const { data: updated, error } = await supabase
      .from("reports")
      .update({
        title: parsed.data.title,
        budget_period: parsed.data.budget_period,
        period_month: parsed.data.period_month,
        period_year: parsed.data.period_year,
        status: keepsFiled ? "submitted" : "draft",
        content,
        reviewed_by: null,
        reviewed_at: null,
      })
      .eq("id", id)
      .select("id")
      .maybeSingle();
    if (error) return { error: error.message };
    if (!updated) return { error: "This report can no longer be edited" };

    if (parsed.data.type === "budget") {
      const { error: delError } = await supabase
        .from("budget_items")
        .delete()
        .eq("report_id", id);
      if (delError) return { error: delError.message };
    }
  } else {
    const { data: created, error } = await supabase
      .from("reports")
      .insert({
        author_id: authorId,
        // Sent only when it says something, so an author's own report is the
        // same insert it always was.
        ...(authorId !== profile.id ? { submitted_by: profile.id } : {}),
        type: parsed.data.type,
        budget_period: parsed.data.budget_period,
        title: parsed.data.title,
        period_month: parsed.data.period_month,
        period_year: parsed.data.period_year,
        status: keepsFiled ? "submitted" : "draft",
        content,
      })
      .select("id")
      .single();
    if (error) {
      return { error: error.message };
    }
    id = created.id as string;
  }

  if (parsed.data.type === "budget") {
    const rows = budgetRows(
      budgetSections,
      id,
      parsed.data.budget_period,
      parsed.data.period_month
    );
    if (rows.length > 0) {
      const { error } = await supabase.from("budget_items").insert(rows);
      if (error) return { error: error.message };
    }
  }

  // Still accepted here, for a form posted by a page loaded before the browser
  // uploads existed. Files this way are capped at 4.5 MB on Vercel.
  const files = formData.getAll("files") as File[];
  const uploadError = await uploadAttachments(supabase, id, profile.id, files);
  if (uploadError) {
    // The report itself was saved; surface the attachment problem.
    return { error: `Report saved, but: ${uploadError}` };
  }

  // Left as a draft so the browser can still write to it — can_edit_report()
  // refuses an author's writes once their report is submitted. (A report that
  // stays filed is not a draft here, and its editor may write to it as it is.)
  if (deferUploads) return { savedReportId: id };

  return finishSave(supabase, id, intent);
}

// The end of a save: file the report if that was asked for, then open it.
async function finishSave(
  supabase: Awaited<ReturnType<typeof createClient>>,
  id: string,
  intent: "draft" | "submitted"
): Promise<ActionState> {
  if (intent === "submitted") {
    const { data: submitted, error } = await supabase
      .from("reports")
      .update({ status: "submitted" })
      .eq("id", id)
      .eq("status", "draft")
      .select("id")
      .maybeSingle();
    if (error) {
      return {
        error: `Report saved as a draft, but could not be submitted: ${error.message}`,
      };
    }
    if (!submitted) {
      // Nothing moved because nothing was a draft. That is the expected end of
      // an edit that kept the report filed, so only a report that is not
      // submitted either has gone wrong.
      const { data: current } = await supabase
        .from("reports")
        .select("status")
        .eq("id", id)
        .maybeSingle();
      if (current?.status !== "submitted") {
        return {
          error: "Report saved, but it could no longer be submitted",
        };
      }
    }
  }

  revalidatePath("/reports");
  revalidatePath("/dashboard");
  // The flag the detail page opens its confirmation on. It rides in the URL
  // because redirect() throws — this action cannot return a success state for
  // useActionToasts to pick up the way saveProjectMonth() does, and the form
  // that would have shown one is unmounted by the navigation.
  redirect(`/reports/${id}${intent === "submitted" ? "?submitted=1" : ""}`);
}

// The second half of a save whose attachments the browser uploaded: called once
// they are all in storage. The report is a draft at this point, so filing it is
// the same status change saveReport makes, guarded the same way — only a draft
// the reader can update is moved, and RLS decides whether they can.
export async function finishReport(
  reportId: string,
  submit: boolean
): Promise<ActionState> {
  await getProfile();
  const supabase = await createClient();
  if (!z.string().uuid().safeParse(reportId).success) {
    return { error: "This report could not be found" };
  }
  return finishSave(supabase, reportId, submit ? "submitted" : "draft");
}

export async function deleteReport(formData: FormData) {
  const reportId = String(formData.get("report_id") ?? "");
  if (!reportId) redirect("/reports");

  const supabase = await createClient();

  // Remove storage objects first (rows cascade with the report).
  const { data: attachments } = await supabase
    .from("report_attachments")
    .select("storage_path")
    .eq("report_id", reportId);
  if (attachments && attachments.length > 0) {
    await supabase.storage
      .from("attachments")
      .remove(attachments.map((a) => a.storage_path));
  }

  await supabase.from("reports").delete().eq("id", reportId);
  revalidatePath("/reports");
  redirect("/reports");
}

export async function bulkDeleteReports(
  _prev: ActionState,
  formData: FormData
): Promise<ActionState> {
  const profile = await getProfile();
  if (!canManageAnyReport(profile.role)) {
    return {
      error:
        "Only an Admin, Vice President or Head of Department can delete multiple reports",
    };
  }

  const parsed = z
    .array(z.string().uuid())
    .min(1)
    .max(200)
    .safeParse(formData.getAll("report_ids"));
  if (!parsed.success) {
    return { error: "Select between 1 and 200 valid reports to delete" };
  }

  const reportIds = [...new Set(parsed.data)];
  const supabase = await createClient();
  const { data: attachments, error: attachmentError } = await supabase
    .from("report_attachments")
    .select("storage_path")
    .in("report_id", reportIds);
  if (attachmentError) return { error: attachmentError.message };

  if (attachments && attachments.length > 0) {
    const { error: storageError } = await supabase.storage
      .from("attachments")
      .remove(attachments.map((attachment) => attachment.storage_path));
    if (storageError) return { error: storageError.message };
  }

  const { error: deleteError } = await supabase
    .from("reports")
    .delete()
    .in("id", reportIds);
  if (deleteError) return { error: deleteError.message };

  revalidatePath("/reports");
  revalidatePath("/dashboard");
  redirect("/reports");
}

export async function deleteAttachment(formData: FormData) {
  const attachmentId = String(formData.get("attachment_id") ?? "");
  const reportId = String(formData.get("report_id") ?? "");
  if (!attachmentId || !reportId) return;

  const supabase = await createClient();
  const { data: deleted } = await supabase
    .from("report_attachments")
    .delete()
    .eq("id", attachmentId)
    .select("storage_path")
    .maybeSingle();
  if (deleted) {
    await supabase.storage.from("attachments").remove([deleted.storage_path]);
  }
  revalidatePath(`/reports/${reportId}`);
}

export async function reviewReport(
  _prev: ActionState,
  formData: FormData
): Promise<ActionState> {
  const profile = await getProfile();
  const reportId = String(formData.get("report_id") ?? "");
  const decision = String(formData.get("decision") ?? "");
  const comment = String(formData.get("comment") ?? "").trim();

  if (!reportId || (decision !== "reviewed" && decision !== "rejected")) {
    return { error: "Invalid review request" };
  }
  if (decision === "reviewed" && !canMarkReviewed(profile.role)) {
    return {
      error: "You do not have permission to mark reports as reviewed",
    };
  }
  if (decision === "rejected" && !canRejectReport(profile.role)) {
    return { error: "You do not have permission to reject a report" };
  }
  if (decision === "rejected" && !comment) {
    return { error: "A comment explaining the rejection is required" };
  }

  const supabase = await createClient();

  // A read of the report used to sit here, to tell a Coordinator that their
  // reach stopped at budget reports. It stopped narrowing anything in 0029, and
  // the two checks above already refuse every decision a role cannot make, so
  // the read went with it — one fewer round trip on every review.

  // The RPC applies the status and feedback atomically; its update/insert still
  // run under the caller's RLS policies.
  const { data: updated, error } = await supabase.rpc("review_report", {
    p_report_id: reportId,
    p_decision: decision,
    p_comment: comment,
  });
  if (error) return { error: error.message };
  if (!updated) return { error: "This report is not awaiting review" };

  revalidatePath(`/reports/${reportId}`);
  revalidatePath("/reports");
  revalidatePath("/dashboard");
  return null;
}

export async function addComment(
  _prev: ActionState,
  formData: FormData
): Promise<ActionState> {
  const profile = await getProfile();
  const reportId = String(formData.get("report_id") ?? "");
  const body = String(formData.get("body") ?? "").trim();

  if (!reportId) return { error: "Missing report" };
  if (!body) return { error: "Comment cannot be empty" };
  if (body.length > 4000) return { error: "Comment is too long" };

  const supabase = await createClient();
  const { error } = await supabase.from("report_comments").insert({
    report_id: reportId,
    author_id: profile.id,
    body,
  });
  if (error) return { error: error.message };

  revalidatePath(`/reports/${reportId}`);
  return null;
}
