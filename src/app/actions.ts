"use server";

import { signIn, signOut } from "@/auth";

export async function signInWithGoogle(formData: FormData) {
  const next = String(formData.get("next") ?? "/");
  // Only allow redirects to pages on this site.
  await signIn("google", { redirectTo: next.startsWith("/") && !next.startsWith("//") ? next : "/" });
}

export async function signOutAction() {
  await signOut({ redirectTo: "/signin" });
}
