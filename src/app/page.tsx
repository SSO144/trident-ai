'use client'

import { useSession } from 'next-auth/react'
import { useAppStore } from '@/lib/store'
import { LandingPage } from '@/components/landing'
import { ChatView } from '@/components/chat-view'
import LoginPage from '@/app/login/page'

export default function Home() {
  const view = useAppStore((s) => s.view)
  const { data: session, status } = useSession()

  if (status === 'loading') return null

  if (status === 'unauthenticated') {
    return <LoginPage />
  }

  if (view === 'chat') return <ChatView />
  return <LandingPage />
}
