'use client'

import { useSession } from 'next-auth/react'
import { ChatView } from '@/components/chat-view'
import LoginPage from '@/app/login/page'

export default function Home() {
  const { status } = useSession()

  if (status === 'loading') return null

  // Not logged in → show login page
  if (status === 'unauthenticated') {
    return <LoginPage />
  }

  // Logged in → go straight to chat (no landing page)
  return <ChatView />
}
