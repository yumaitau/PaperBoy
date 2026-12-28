import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AuthForm } from "@/components/auth-form";
import { safeAuthCallbackPath } from "@/lib/organization-invite-access";
import { getSession } from "@/lib/session";
import { signUpIsOpen } from "@/lib/organizations";

export const metadata: Metadata = {
  title: "Sign in · PaperBoy",
};

type SignInPageProps = {
  searchParams: Promise<{ callbackURL?: string | string[] }>;
};

export default async function SignInPage({ searchParams }: SignInPageProps) {
  const next = safeAuthCallbackPath((await searchParams).callbackURL);
  if (await getSession()) {
    redirect(next);
  }

  return (
    <AuthForm
      allowSignUp={await signUpIsOpen()}
      callbackURL={next}
      mode="sign-in"
    />
  );
}
