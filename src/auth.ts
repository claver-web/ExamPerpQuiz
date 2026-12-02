import NextAuth from "next-auth";
import { authConfig } from "./auth.config";
import { upsertAccount } from "./lib/accounts";

declare module "next-auth" {
  interface Session {
    user: { id: string; name?: string | null; email?: string | null; image?: string | null };
  }
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  ...authConfig,
  callbacks: {
    /** Only Google accounts with a verified email may sign in. */
    async signIn({ profile }) {
      if (!profile?.sub || !profile.email || profile.email_verified === false) return false;
      await upsertAccount({ id: profile.sub, email: profile.email, name: profile.name, image: profile.picture as string | undefined });
      return true;
    },
    /** Remember Google's stable user id in the session cookie. */
    jwt({ token, profile }) {
      if (profile?.sub) token.uid = profile.sub;
      return token;
    },
    session({ session, token }) {
      if (typeof token.uid === "string") session.user.id = token.uid;
      return session;
    },
  },
});
