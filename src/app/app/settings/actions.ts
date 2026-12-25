"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { requireSession } from "@/lib/session";
import { canonicalTimeZone } from "@/lib/time";

export async function updateTimeZoneAction(formData: FormData) {
  await requireSession();

  const timezone = canonicalTimeZone(formData.get("timezone"));

  if (!timezone) {
    redirect("/app/settings?error=invalid-timezone");
  }

  try {
    await auth.api.updateUser({
      body: { timezone },
      headers: await headers(),
    });
  } catch {
    console.error("PaperBoy timezone update failed.");
    redirect("/app/settings?error=save-failed");
  }

  revalidatePath("/app", "layout");
  redirect("/app/settings?saved=timezone");
}
