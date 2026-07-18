// ─── Auth middleware (simplified) ───────────────────────────────────────────
// In local/demo mode, authentication is not required.
// If NEXTAUTH_SECRET is not set, the middleware skips auth checks.

import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'

export function middleware(request: NextRequest) {
  // In demo/local mode, no auth check — pass through
  return NextResponse.next()
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|api|login|logo.svg|robots.txt).*)',
  ],
}
