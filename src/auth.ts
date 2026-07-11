// ─── NextAuth v5 config (App Router) ────────────────────────────────────────
// Google OAuth + JWT strategy (no DB needed for sessions — Supabase stores
// user data separately, but the session itself is a signed JWT cookie).
//
// Env vars required:
//   NEXTAUTH_SECRET          (32+ char random string — used to sign JWTs)
//   NEXTAUTH_URL             (your production URL, e.g. https://yourapp.vercel.app)
//   GOOGLE_CLIENT_ID         (from Google Cloud Console)
//   GOOGLE_CLIENT_SECRET     (from Google Cloud Console)
//   ADMIN_EMAIL              (your email — gets access to /admin dashboard)

import NextAuth from 'next-auth'
import Google from 'next-auth/providers/google'

export const { handlers, auth, signIn, signOut } = NextAuth({
  providers: [
    Google({
      clientId: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
      authorization: {
        params: {
          prompt: 'consent',
          access_type: 'offline',
          response_type: 'code',
        },
      },
    }),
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
    // Only allow signed-in users (no public access to chat)
    authorized({ auth, request: { nextUrl } }) {
      const isLoggedIn = !!auth?.user
      const paths = ['/login', '/api/auth']
      const isProtected = !paths.some(p => nextUrl.pathname.startsWith(p))
      if (isProtected) {
        return isLoggedIn  // redirect to /login if not logged in
      }
      return true
    },
  },
  pages: {
    signIn: '/login',
  },
})
