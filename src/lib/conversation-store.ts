// ─── Conversation store (Supabase-backed when logged in) ───────────────────
// Replaces localStorage for conversation persistence when a user is logged in.
// Falls back to localStorage for anonymous users (auth not configured).
//
// Tables:
//   conversations (id, user_id, title, created_at, updated_at)
//   messages (id, conversation_id, role, content, agent, tritos_mode, created_at)

import { getSupabaseServer, isSupabaseConfigured } from './supabase-server'

export interface DbConversation {
  id: string
  user_id: string
  title: string
  created_at: string
  updated_at: string
}

export interface DbMessage {
  id: string
  conversation_id: string
  role: string
  content: string
  agent: string | null
  tritos_mode: boolean
  created_at: string
}

/**
 * Load all conversations for a user, newest first.
 */
export async function loadConversations(userId: string): Promise<DbConversation[]> {
  if (!isSupabaseConfigured()) return []
  const supabase = getSupabaseServer() as any
  const { data, error } = await supabase
    .from('conversations')
    .select('*')
    .eq('user_id', userId)
    .order('updated_at', { ascending: false })
  if (error) {
    console.error('[conversation-store] loadConversations error:', error.message)
    return []
  }
  return data as DbConversation[]
}

/**
 * Load all messages for a conversation, oldest first.
 */
export async function loadMessages(conversationId: string): Promise<DbMessage[]> {
  if (!isSupabaseConfigured()) return []
  const supabase = getSupabaseServer() as any
  const { data, error } = await supabase
    .from('messages')
    .select('*')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: true })
  if (error) {
    console.error('[conversation-store] loadMessages error:', error.message)
    return []
  }
  return data as DbMessage[]
}

/**
 * Create a new conversation. Returns the created row.
 */
export async function createConversation(
  userId: string,
  title: string = 'New Chat',
): Promise<DbConversation | null> {
  if (!isSupabaseConfigured()) return null
  const supabase = getSupabaseServer() as any
  const { data, error } = await supabase
    .from('conversations')
    .insert({ user_id: userId, title })
    .select()
    .single()
  if (error) {
    console.error('[conversation-store] createConversation error:', error.message)
    return null
  }
  return data as DbConversation
}

/**
 * Update conversation title + updated_at timestamp.
 */
export async function touchConversation(conversationId: string, title?: string): Promise<void> {
  if (!isSupabaseConfigured()) return
  const supabase = getSupabaseServer() as any
  const updates: Record<string, string> = { updated_at: new Date().toISOString() }
  if (title) updates.title = title
  await supabase.from('conversations').update(updates).eq('id', conversationId)
}

/**
 * Save a message to a conversation.
 */
export async function saveMessage(
  conversationId: string,
  role: string,
  content: string,
  agent: string | null = null,
  tritosMode: boolean = false,
): Promise<DbMessage | null> {
  if (!isSupabaseConfigured()) return null
  const supabase = getSupabaseServer() as any
  const { data, error } = await supabase
    .from('messages')
    .insert({
      conversation_id: conversationId,
      role,
      content,
      agent,
      tritos_mode: tritosMode,
    })
    .select()
    .single()
  if (error) {
    console.error('[conversation-store] saveMessage error:', error.message)
    return null
  }
  // Also touch the conversation's updated_at
  await touchConversation(conversationId)
  return data as DbMessage
}

/**
 * Delete a conversation and all its messages.
 */
export async function deleteConversation(conversationId: string): Promise<void> {
  if (!isSupabaseConfigured()) return
  const supabase = getSupabaseServer() as any
  // Messages are deleted via ON DELETE CASCADE in the migration
  await supabase.from('conversations').delete().eq('id', conversationId)
}

/**
 * Rename a conversation.
 */
export async function renameConversation(conversationId: string, title: string): Promise<void> {
  await touchConversation(conversationId, title)
}
