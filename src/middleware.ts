// ─── Auth middleware ────────────────────────────────────────────────────────
// Protects PAGE routes only. API routes handle their own auth via auth()
// inside the route handler — middleware doesn't touch them.
//
// If not logged in → redirect to /login.
//
// Uses NextAuth v4's withAuth pattern for middleware.

import { withAuth } from 'next-auth/middleware'
import { NextResponse } from 'next/server'

export default withAuth({
  pages: {
    signIn: '/login',
  },
})

export const config = {
  matcher: [
    /*
     * Match all PAGE paths except:
     * - _next/static, _next/image (Next.js internals)
     * - All public assets (favicons, logos, images, etc.)
     * - api/* (API routes handle their own auth — don't gate them here,
     *   otherwise fetch calls from the client may fail due to redirect
     *   responses instead of JSON)
     * - login (the login page itself)
     */
    '/((?!_next/static|_next/image|favicon.ico|favicon-16x16.png|favicon-32x32.png|apple-touch-icon.png|logo.png|logo.svg|logo-icon.png|logo-icon-lg.png|mascot.png|tritos.png|tritos-icon.png|agent-avatar.png|banner.png|robots.txt|api|login).*)',
  ],
}
