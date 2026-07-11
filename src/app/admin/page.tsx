import { redirect } from 'next/navigation'
import { auth } from '@/auth'
import { getSupabaseServer } from '@/lib/supabase-server'
import { isAdmin } from '@/lib/auth-helpers'
import Image from 'next/image'

export const dynamic = 'force-dynamic'

export default async function AdminPage() {
  const session = await auth()
  if (!session?.user?.email) redirect('/login')
  if (!isAdmin(session.user.email)) redirect('/')

  let users: any[] = []
  let stats = { total: 0, active7d: 0, totalRequests: 0, totalConversations: 0 }
  try {
    const supabase = getSupabaseServer()
    const { data: usersData } = await supabase
      .from('users')
      .select('*')
      .order('last_seen', { ascending: false })
      .limit(1000)
    users = usersData || []

    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()
    stats.total = users.length
    stats.active7d = users.filter(u => u.last_seen > sevenDaysAgo).length
    stats.totalRequests = users.reduce((sum, u) => sum + (u.total_requests || 0), 0)

    const { count } = await supabase
      .from('conversations')
      .select('*', { count: 'exact', head: true })
    stats.totalConversations = count || 0
  } catch (e) {
    console.error('[admin] error:', e)
  }

  return (
    <div className="min-h-screen bg-background p-6">
      <div className="max-w-5xl mx-auto">
        <header className="flex items-center justify-between mb-6">
          <h1 className="text-2xl font-semibold text-foreground">Admin Dashboard</h1>
          <a href="/" className="text-sm text-muted-foreground hover:text-foreground">← Back to app</a>
        </header>

        {/* Stats */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-6">
          <StatCard label="Total Users" value={stats.total} />
          <StatCard label="Active (7d)" value={stats.active7d} />
          <StatCard label="Total Requests" value={stats.totalRequests} />
          <StatCard label="Conversations" value={stats.totalConversations} />
        </div>

        {/* Users table */}
        <div className="bg-card border border-border rounded-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-border">
            <h2 className="text-sm font-medium text-foreground">Recent Users (last 1000)</h2>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-muted/50">
                <tr className="text-left text-xs text-muted-foreground">
                  <th className="px-4 py-2 font-medium">User</th>
                  <th className="px-4 py-2 font-medium">Email</th>
                  <th className="px-4 py-2 font-medium">First Seen</th>
                  <th className="px-4 py-2 font-medium">Last Seen</th>
                  <th className="px-4 py-2 font-medium text-right">Requests</th>
                </tr>
              </thead>
              <tbody>
                {users.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-8 text-center text-muted-foreground">
                      No users yet. Once people sign in, they'll appear here.
                    </td>
                  </tr>
                ) : (
                  users.map((u) => (
                    <tr key={u.id} className="border-t border-border hover:bg-accent/50">
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2.5">
                          {u.picture_url ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={u.picture_url} alt={u.name || ''} className="w-8 h-8 rounded-full object-cover" />
                          ) : (
                            <div className="w-8 h-8 rounded-full bg-muted flex items-center justify-center text-xs font-medium text-muted-foreground">
                              {(u.name || u.email || '?')[0]?.toUpperCase()}
                            </div>
                          )}
                          <span className="text-foreground font-medium">{u.name || 'Unknown'}</span>
                        </div>
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">{u.email}</td>
                      <td className="px-4 py-3 text-muted-foreground text-xs">
                        {new Date(u.first_seen).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground text-xs">
                        {timeAgo(u.last_seen)}
                      </td>
                      <td className="px-4 py-3 text-right text-foreground font-mono text-xs">
                        {u.total_requests || 0}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  )
}

function StatCard({ label, value }: { label: string; value: number }) {
  return (
    <div className="bg-card border border-border rounded-xl p-4">
      <p className="text-xs text-muted-foreground mb-1">{label}</p>
      <p className="text-2xl font-semibold text-foreground tabular-nums">{value.toLocaleString()}</p>
    </div>
  )
}

function timeAgo(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime()
  const mins = Math.floor(diff / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return `${hrs}h ago`
  const days = Math.floor(hrs / 24)
  if (days < 7) return `${days}d ago`
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}
