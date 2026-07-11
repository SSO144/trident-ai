// ─── Auth middleware ────────────────────────────────────────────────────────
// Protects all routes except /login and /api/auth/* (the OAuth callback).
// If not logged in → redirect to /login.
// If logged in and on /login → redirect to /.
//
// This runs on every request before the page renders, so unauthenticated
// users never see the chat UI.

export { auth as middleware } from '@/auth'

export const config = {
  matcher: [
    /*
     * Match all request paths except:
     * - _next/static (static files)
     * - _next/image (image optimization)
     * - favicon.ico, logos, public assets
     * - api/auth/* (OAuth callbacks — must be public)
     * - login (the login page itself)
     */
    '/((?!_next/static|_next/image|favicon.ico|favicon-16x16.png|favicon-32x32.png|apple-touch-icon.png|logo.png|logo.svg|logo-icon.png|logo-icon-lg.png|mascot.png|tritos.png|tritos-icon.png|agent-avatar.png|banner.png|robots.txt|api/auth|login).*)',
  ],
}
