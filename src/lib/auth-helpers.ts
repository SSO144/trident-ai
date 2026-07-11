// ─── Auth helpers — bridge NextAuth sessions to Supabase user rows ──────────
// On every request, getOrCreateUser() is called with the NextAuth session.
// If the user exists in Supabase, update their last_seen. If not, create them.
// Returns the Supabase user row (id, email, name, picture_url, etc.).

import { getSupabaseServer, isSupabaseConfigured } from './supabase-server'

export interface DbUser {
  id: string
  email: string
  name: string | null
  picture_url: string | null
  first_seen: string
  last_seen: string
  total_requests: number
}

/**
 * Get the Supabase user row for a NextAuth session, creating it on first login.
 * Updates last_seen + increments total_requests on every call.
 *
 * If Supabase isn't configured, returns null — caller should fall back to
 * anonymous behavior (no persistence).
 */
export async function getOrCreateUser(
  session: { user?: { email?: string | null; name?: string | null; image?: string | null } } | null,
): Promise<DbUser | null> {
  if (!session?.user?.email) return null
  if (!isSupabaseConfigured()) return null

  const supabase = getSupabaseServer() as any
  const email = session.user.email
  const name = session.user.name || null
  const pictureUrl = session.user.image || null

  // Upsert: insert if not exists, update last_seen + picture if does
  const { data, error } = await supabase
    .from('users')
    .upsert(
      {
        email,
        name,
        picture_url: pictureUrl,
        last_seen: new Date().toISOString(),
      },
      {
        onConflict: 'email',
        ignoreDuplicates: false,
      },
    )
    .select()
    .single()

  if (error) {
    console.error('[auth-helpers] getOrCreateUser error:', error.message)
    return null
  }

  // Increment total_requests (separate query because upsert doesn't easily
  // support incrementing without a stored procedure)
  const userData = data as any
  await supabase
    .from('users')
    .update({ total_requests: (userData.total_requests || 0) + 1 })
    .eq('id', userData.id)

  return userData as DbUser
}

/** True if the given email is the admin (per ADMIN_EMAIL env var). */
export function isAdmin(email?: string | null): boolean {
  if (!email) return false
  return email === process.env.ADMIN_EMAIL
}
