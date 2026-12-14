import type { SessionRecord } from '../../shared/contracts'

export function withPendingControls(
  record: SessionRecord,
  pending: readonly {
    sessionId: string
    id: string
    createdAt: number
    kind: 'question' | 'permission'
    tool: string | null
  }[],
): SessionRecord {
  const input = pending.filter((p) => p.sessionId === record.id)
  return input.length
    ? {
        ...record,
        status: 'needs-attention' as const,
        statusChangedAt: Math.min(...input.map((p) => p.createdAt)),
        attention: [
          ...record.attention.filter((a) => !input.some((p) => p.id === a.id)),
          ...input.map((p) => ({ id: p.id, kind: p.kind, tool: p.tool })),
        ],
      }
    : record
}
