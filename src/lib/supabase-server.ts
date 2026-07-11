// ─── Supabase client (server-side) ──────────────────────────────────────────
// Used in API routes and server components. Reads/writes go through the
// service_role key (bypasses RLS) — server-only, never bundled to client.
//
// Env vars:
//   SUPABASE_URL              (https://xyz.supabase.co)
//   SUPABASE_SERVICE_ROLE_KEY (server-only secret — never expose)

import { createClient } from '@supabase/supabase-js'

const supabaseUrl = process.env.SUPABASE_URL || ''
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || ''

// Lazy-init so the build doesn't crash if env vars aren't set
let _client: ReturnType<typeof createClient> | null = null

export function getSupabaseServer() {
  if (!supabaseUrl || !supabaseServiceKey) {
    throw new Error('Supabase not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY env vars.')
  }
  if (!_client) {
    _client = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    })
  }
  return _client
}

/** True if Supabase env vars are configured. */
export function isSupabaseConfigured(): boolean {
  return !!(supabaseUrl && supabaseServiceKey)
}
