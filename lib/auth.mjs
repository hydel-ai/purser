import crypto from "node:crypto";
import NextAuth from "next-auth";
import GitHub from "next-auth/providers/github";
import Google from "next-auth/providers/google";
import Credentials from "next-auth/providers/credentials";
import { sql } from "./db.mjs";
import { getOrCreateAuthSecret, isDevAuthMode } from "./secrets.mjs";

async function upsertUser({ id, email, name, image }) {
  const existing = await sql("SELECT id FROM users WHERE email = $1", [email]);
  if (existing[0]) {
    await sql("UPDATE users SET name = $1, image = $2 WHERE id = $3", [name || null, image || null, existing[0].id]);
    return existing[0].id;
  }
  const userId = id || `usr_${crypto.randomBytes(8).toString("hex")}`;
  await sql(
    "INSERT INTO users (id, email, name, image, created_at_ms) VALUES ($1, $2, $3, $4, $5)",
    [userId, email, name || null, image || null, Date.now()]
  );
  return userId;
}

let authRef;

export async function getAuth() {
  if (authRef) return authRef;
  const secret = await getOrCreateAuthSecret();
  const providers = [];

  if (process.env.AUTH_GITHUB_ID && process.env.AUTH_GITHUB_SECRET) {
    providers.push(
      GitHub({
        clientId: process.env.AUTH_GITHUB_ID,
        clientSecret: process.env.AUTH_GITHUB_SECRET
      })
    );
  }
  if (process.env.AUTH_GOOGLE_ID && process.env.AUTH_GOOGLE_SECRET) {
    providers.push(
      Google({
        clientId: process.env.AUTH_GOOGLE_ID,
        clientSecret: process.env.AUTH_GOOGLE_SECRET
      })
    );
  }
  if (isDevAuthMode()) {
    providers.push(
      Credentials({
        id: "dev",
        name: "Local Dev",
        credentials: {
          mode: { label: "mode", type: "text" }
        },
        async authorize() {
          // Re-check at authorize time so a stale provider registration cannot bypass.
          if (!isDevAuthMode()) return null;
          const userId = await upsertUser({
            id: "usr_dev_local",
            email: "dev@local",
            name: "Dev User",
            image: null
          });
          return { id: userId, email: "dev@local", name: "Dev User" };
        }
      })
    );
  }

  authRef = NextAuth({
    secret,
    providers,
    session: { strategy: "jwt" },
    pages: { signIn: "/login" },
    trustHost: true,
    callbacks: {
      async signIn({ user, account }) {
        if (account?.provider === "dev") return isDevAuthMode();
        if (!user?.email) return false;
        const userId = await upsertUser({
          id: user.id,
          email: user.email,
          name: user.name,
          image: user.image
        });
        user.id = userId;
        return true;
      },
      async jwt({ token, user }) {
        if (user?.email) {
          const rows = await sql("SELECT id FROM users WHERE email = $1", [user.email]);
          token.uid = rows[0]?.id || user.id;
        }
        return token;
      },
      async session({ session, token }) {
        if (session.user) session.user.id = token.uid || token.sub;
        return session;
      }
    }
  });
  return authRef;
}

export async function requireSession() {
  const auth = await getAuth();
  const session = await auth.auth();
  if (!session?.user?.id) return null;
  return session;
}
