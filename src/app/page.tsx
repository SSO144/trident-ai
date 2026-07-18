'use client'

import { ChatView } from '@/components/chat-view'

export default function Home() {
  // v1.1: Skip auth requirement for demo/local mode — go straight to chat
  return <ChatView />
}
