'use client'

import { SessionProvider } from 'next-auth/react'

export function Providers({ children }: { children: React.ReactNode }) {
  // Wrap in SessionProvider but don't require auth — allows the app to work
  // in demo mode without Google OAuth configured
  return <SessionProvider>{children}</SessionProvider>
}
