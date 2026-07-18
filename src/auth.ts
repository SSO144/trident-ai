// ─── NextAuth v4 config (App Router) ────────────────────────────────────────
// Google OAuth + JWT strategy (no DB needed for sessions — Supabase stores
// user data separately, but the session itself is a signed JWT cookie).
//
// Env vars required (production / Vercel):
//   NEXTAUTH_SECRET          (32+ char random string — used to sign JWTs)
//   NEXTAUTH_URL             (your production URL, e.g. https://yourapp.vercel.app)
//   GOOGLE_CLIENT_ID         (from Google Cloud Console)
//   GOOGLE_CLIENT_SECRET     (from Google Cloud Console)
//   ADMIN_EMAIL              (your email — gets access to /admin dashboard)
//
// Fallback: If GOOGLE_CLIENT_ID is not set, a credentials provider is used
// instead (auto-login demo mode). This allows local development without
// Google OAuth configured.

import NextAuth, { type NextAuthOptions } from 'next-auth'
import Google from 'next-auth/providers/google'
import Credentials from 'next-auth/providers/credentials'

const hasGoogleOAuth = !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET)

export const authOptions: NextAuthOptions = {
  providers: [
    // Google OAuth (production) — only enabled when env vars are configured
    ...(hasGoogleOAuth
      ? [Google({
          clientId: process.env.GOOGLE_CLIENT_ID!,
          clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
          authorization: {
            params: {
              prompt: 'consent',
              access_type: 'offline',
              response_type: 'code',
            },
          },
        })]
      : // Demo credentials (local dev) — auto-login without Google
        [Credentials({
          name: 'Demo',
          credentials: {},
          async authorize() {
            return {
              id: 'demo-user',
              email: 'demo@tridentai.app',
              name: 'Demo User',
            }
          },
        })]),
  ],
  session: {
    strategy: 'jwt',
    maxAge: 30 * 24 * 60 * 60,  // 30 days
  },
  callbacks: {
    // Inject user info into the JWT on first sign-in
    async jwt({ token, account, profile }) {
      if (account && profile) {
        token.email = profile.email
        token.name = profile.name
        token.picture = (profile as any).picture || (profile as any).avatar_url
      }
      return token
    },
    // Expose user info to the client session
    async session({ session, token }) {
      if (session.user) {
        session.user.email = token.email as string
        session.user.name = token.name as string
        session.user.image = token.picture as string
      }
      return session
    },
  },
  pages: {
    signIn: '/login',
  },
}

// Export auth function for server-side use (getServerSession wrapper)
export const auth = () => {
  // In NextAuth v4, we use getServerSession with authOptions
  // This is imported lazily to avoid circular deps
  const { getServerSession } = require('next-auth')
  return getServerSession(authOptions)
}

export default NextAuth(authOptions)
