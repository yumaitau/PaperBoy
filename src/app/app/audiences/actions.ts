"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import {
  AudienceError,
  MAX_CONTACT_CSV_BYTES,
  parseAudienceSearch,
} from "@/lib/audience-core";
import {
  createAudience,
  createContact,
  deleteAudience,
  deleteContact,
  deleteUnsubscribedContacts,
  importContacts,
  resubscribeContact,
  updateAudience,
  updateContact,
} from "@/lib/audiences";
import { AuthorizationError, can } from "@/lib/authorization";
import { changedFields } from "@/lib/changed-fields";
import { firstIssue } from "@/lib/console-flash";
import { CSV_NOT_UTF8 } from "@/lib/csv";
import { SegmentError } from "@/lib/segment-core";
import { createSegment, deleteSegment } from "@/lib/segments";
import { requireOrganization } from "@/lib/session";

function message(error: unknown): string {
  if (error instanceof AuthorizationError) {
    return "Your role does not allow that audience change.";
  }
  if (error instanceof AudienceError) {
    switch (error.code) {
      case "AUDIENCE_EXISTS": return "An audience with that name already exists.";
      case "AUDIENCE_NOT_FOUND": return "That audience is no longer available.";
      case "CONTACT_EXISTS": return "That email address already belongs to this audience.";
      case "CONTACT_NOT_FOUND": return "That contact is no longer available.";
      case "CSV_TOO_LARGE": return "CSV files must not exceed 1 MiB.";
      case "MEMBERSHIP_REQUIRED": return "Your organisation membership is no longer available.";
      case "VALIDATION_ERROR": return firstIssue(error.issues, "Check the audience input.");
      default: return "That audience action is no longer available.";
    }
  }
  if (error instanceof SegmentError) {
    switch (error.code) {
      case "CSV_TOO_LARGE": return "CSV files must not exceed 1 MiB.";
      case "MEMBERSHIP_REQUIRED": return "Your organisation membership is no longer available.";
      case "SEGMENT_EXISTS": return "A segment with that name already exists.";
      case "SEGMENT_NOT_FOUND": return "That segment is no longer available.";
      case "VALIDATION_ERROR": return firstIssue(error.issues, "Check the segment name.");
      default: return "That segment action is no longer available.";
    }
  }
  console.error("PaperBoy console audience action failed.");
  return "That audience action could not be completed. Try again.";
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function formString(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === "string" ? value : "";
}

function destination(audienceId: string | null, values: Record<string, string>) {
  const query = new URLSearchParams(values);
  if (audienceId && UUID_PATTERN.test(audienceId)) {
    query.set("audience", audienceId);
  }
  return `/app/audiences?${query}`;
}

function errorRedirect(
  error: unknown,
  audienceId: string | null,
  place: Record<string, string> = {},
): never {
  redirect(destination(audienceId, { ...place, error: message(error) }));
}

/** The search and page a contact row was on, so that saving it does not lose them. */
function contactPlace(formData: FormData): Record<string, string> {
  const search = parseAudienceSearch(formData.get("contactQuery"));
  const page = formString(formData, "contactPage");
  return {
    ...(search ? { contactQuery: search } : {}),
    ...(/^[1-9]\d{0,6}$/.test(page) && page !== "1" ? { contactPage: page } : {}),
  };
}

async function context(form?: FormData) {
  const { organization, session } = await requireOrganization(form);
  return {
    actorUserId: session.user.id,
    orgId: organization.id,
    role: organization.role,
  };
}

export async function createAudienceAction(formData: FormData) {
  const actor = await context(formData);
  let created: Awaited<ReturnType<typeof createAudience>>;
  try {
    created = await createAudience({
      ...actor,
      payload: { name: formData.get("name") },
    });
  } catch (error) {
    errorRedirect(error, null);
  }
  revalidatePath("/app/audiences");
  revalidatePath("/app/broadcasts");
  redirect(destination(created.id, { saved: "audience-created" }));
}

export async function updateAudienceAction(formData: FormData) {
  const actor = await context();
  const audienceId = formString(formData, "audienceId");
  try {
    await updateAudience({
      ...actor,
      audienceId,
      payload: { name: formData.get("name") },
    });
  } catch (error) { errorRedirect(error, audienceId); }
  revalidatePath("/app/audiences");
  revalidatePath("/app/broadcasts");
  redirect(destination(audienceId, { saved: "audience-updated" }));
}

export async function deleteAudienceAction(formData: FormData) {
  const actor = await context();
  const audienceId = formString(formData, "audienceId");
  if (!can(actor.role, "audiences.delete")) {
    errorRedirect(new AuthorizationError("audiences.delete"), audienceId);
  }
  if (formData.get("confirm") !== "yes") {
    redirect(destination(audienceId, { error: "Confirm audience and contact deletion." }));
  }
  try { await deleteAudience({ ...actor, audienceId }); }
  catch (error) { errorRedirect(error, audienceId); }
  revalidatePath("/app/audiences");
  revalidatePath("/app/broadcasts");
  redirect(destination(null, { saved: "audience-deleted" }));
}

export async function createContactAction(formData: FormData) {
  const actor = await context();
  const audienceId = formString(formData, "audienceId");
  try {
    await createContact({
      ...actor,
      audienceId,
      payload: { email: formData.get("email"), name: formData.get("name") },
    });
  } catch (error) { errorRedirect(error, audienceId); }
  revalidatePath("/app/audiences");
  revalidatePath("/app/broadcasts");
  redirect(destination(audienceId, { saved: "contact-created" }));
}

export async function updateContactAction(formData: FormData) {
  const actor = await context();
  const audienceId = formString(formData, "audienceId");
  const place = contactPlace(formData);
  const payload = changedFields(formData, ["email", "name"]);
  if (!payload) redirect(destination(audienceId, { ...place, saved: "contact-unchanged" }));
  try {
    await updateContact({
      ...actor,
      audienceId,
      contactId: formString(formData, "contactId"),
      payload,
    });
  } catch (error) { errorRedirect(error, audienceId, place); }
  revalidatePath("/app/audiences");
  revalidatePath("/app/broadcasts");
  redirect(destination(audienceId, { ...place, saved: "contact-updated" }));
}

export async function resubscribeContactAction(formData: FormData) {
  const actor = await context();
  const audienceId = formString(formData, "audienceId");
  const place = contactPlace(formData);
  if (formData.get("confirm") !== "yes") {
    redirect(destination(audienceId, { ...place, error: "Confirm that this person asked for mail again." }));
  }
  try {
    await resubscribeContact({
      ...actor,
      audienceId,
      contactId: formString(formData, "contactId"),
    });
  } catch (error) { errorRedirect(error, audienceId, place); }
  revalidatePath("/app/audiences");
  revalidatePath("/app/broadcasts");
  redirect(destination(audienceId, { ...place, saved: "contact-resubscribed" }));
}

export async function deleteContactAction(formData: FormData) {
  const actor = await context();
  const audienceId = formString(formData, "audienceId");
  const place = contactPlace(formData);
  if (!can(actor.role, "audiences.delete")) {
    errorRedirect(new AuthorizationError("audiences.delete"), audienceId, place);
  }
  if (formData.get("confirm") !== "yes") {
    redirect(destination(audienceId, { ...place, error: "Confirm contact deletion." }));
  }
  try {
    await deleteContact({
      ...actor,
      audienceId,
      contactId: formString(formData, "contactId"),
    });
  } catch (error) { errorRedirect(error, audienceId, place); }
  revalidatePath("/app/audiences");
  revalidatePath("/app/broadcasts");
  redirect(destination(audienceId, { ...place, saved: "contact-deleted" }));
}

export async function deleteUnsubscribedContactsAction(formData: FormData) {
  const actor = await context();
  const audienceId = formString(formData, "audienceId");
  if (!can(actor.role, "audiences.delete")) {
    errorRedirect(new AuthorizationError("audiences.delete"), audienceId);
  }
  if (formData.get("confirm") !== "yes") {
    redirect(destination(audienceId, { error: "Confirm unsubscribed contact deletion." }));
  }
  // This removes every unsubscribed contact in the audience, never only the rows
  // a search happens to show, so it is refused outright while one is active.
  // The console also disables the control; this is the authoritative check.
  const activeSearch = parseAudienceSearch(formData.get("contactQuery"));
  if (activeSearch) {
    redirect(
      destination(audienceId, {
        contactQuery: activeSearch,
        error:
          "Clear the contact search before deleting unsubscribed contacts. This removes every unsubscribed contact in the audience, not only the rows shown.",
      }),
    );
  }
  let result: Awaited<ReturnType<typeof deleteUnsubscribedContacts>>;
  try {
    result = await deleteUnsubscribedContacts({ ...actor, audienceId });
  } catch (error) { errorRedirect(error, audienceId); }
  revalidatePath("/app/audiences");
  revalidatePath("/app/broadcasts");
  redirect(
    destination(audienceId, {
      deleted: String(result.deleted),
      saved: "unsubscribed-deleted",
    }),
  );
}

export async function importContactsAction(formData: FormData) {
  const actor = await context();
  const audienceId = formString(formData, "audienceId");
  if (!can(actor.role, "audiences.manage")) {
    errorRedirect(new AuthorizationError("audiences.manage"), audienceId);
  }
  const upload = formData.get("csv");
  let result: Awaited<ReturnType<typeof importContacts>>;
  try {
    if (!(upload instanceof File) || upload.size === 0) {
      throw new AudienceError("VALIDATION_ERROR", [
        { field: "csv", message: "Choose a non-empty CSV file." },
      ]);
    }
    if (upload.size > MAX_CONTACT_CSV_BYTES) throw new AudienceError("CSV_TOO_LARGE");
    const buffer = await upload.arrayBuffer();
    if (buffer.byteLength > MAX_CONTACT_CSV_BYTES) {
      throw new AudienceError("CSV_TOO_LARGE");
    }
    let csv: string;
    try {
      csv = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch {
      throw new AudienceError("VALIDATION_ERROR", [
        { field: "csv", message: CSV_NOT_UTF8 },
      ]);
    }
    result = await importContacts({ ...actor, audienceId, csv });
  } catch (error) { errorRedirect(error, audienceId); }
  revalidatePath("/app/audiences");
  revalidatePath("/app/broadcasts");
  redirect(
    destination(audienceId, {
      created: String(result.created),
      saved: "contacts-imported",
      unchanged: String(result.unchanged),
      updated: String(result.updated),
    }),
  );
}

export async function createSegmentAction(formData: FormData) {
  const actor = await context(formData);
  try {
    await createSegment({ ...actor, payload: { name: formData.get("name") } });
  } catch (error) {
    errorRedirect(error, null);
  }
  revalidatePath("/app/audiences");
  revalidatePath("/app/broadcasts");
  redirect(destination(null, { saved: "segment-created" }));
}

export async function deleteSegmentAction(formData: FormData) {
  const actor = await context();
  if (!can(actor.role, "segments.delete")) {
    errorRedirect(new AuthorizationError("segments.delete"), null);
  }
  if (formData.get("confirm") !== "yes") {
    redirect(destination(null, { error: "Confirm segment deletion." }));
  }
  try {
    await deleteSegment({
      ...actor,
      segmentId: formString(formData, "segmentId"),
    });
  } catch (error) {
    errorRedirect(error, null);
  }
  revalidatePath("/app/audiences");
  revalidatePath("/app/broadcasts");
  redirect(destination(null, { saved: "segment-deleted" }));
}
