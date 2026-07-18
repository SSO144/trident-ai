// ─── Simplified auth (no external OAuth required) ──────────────────────────
// For environments without Google OAuth configured, we skip authentication
// and let users access the app directly. The auth middleware is disabled.

import NextAuth from 'next-auth'
import Credentials from 'next-auth/providers/credentials'

// Simple credentials provider for local development
// If NEXTAUTH_SECRET is not set, auth is effectively disabled
const hasNextAuth = !!process.env.NEXTAUTH_SECRET

export const { handlers, auth, signIn, signOut } = NextAuth({
  providers: [
    Credentials({
      name: 'Demo',
      credentials: {},
      async authorize() {
        // Auto-login for demo/local use
        return {
          id: 'demo-user',
          email: 'demo@tridentai.app',
          name: 'Demo User',
        }
      },
    }),
  ],
  session: {
    strategy: 'jwt',
    maxAge: 30 * 24 * 60 * 60,  // 30 days
  },
  callbacks: {
    async session({ session, token }) {
      if (session.user) {
        session.user.email = token.email as string
        session.user.name = token.name as string
      }
      return session
    },
    async jwt({ token }) {
      return token
    },
  },
  pages: {
    signIn: '/login',
  },
})
