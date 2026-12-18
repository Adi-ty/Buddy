import { DatabaseSync } from 'node:sqlite'
import { opencode } from './tracking/adapters/opencode'

// OpenCode's completion event has no assistant text. Only query the watched
// session, and require a new, finished assistant message from this turn.
export function openCodeReply(id: string, since: number, path = opencode.nameStorage?.path()) {
  if (!path) return ''
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(path, { readOnly: true })
    if (
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='session_message'").get()
    ) {
      const recent = db
        .prepare(
          `SELECT type,data FROM session_message WHERE session_id=? ORDER BY seq DESC LIMIT 2`,
        )
        .all(id)
      const latest = recent[0]
      if (latest) {
        const idle = latest.type === 'idle'
        if (idle && JSON.parse(String(latest.data)).outcome !== 'succeeded') return ''
        const assistant = idle ? recent[1] : latest
        if (assistant?.type !== 'assistant') return ''
        const data = JSON.parse(String(assistant.data))
        if (data.error || data.finish !== 'stop' || !(data.time?.completed >= since)) return ''
        return data.content
          .flatMap((part: { type: string; text?: string; synthetic?: boolean }) =>
            part.type === 'text' && !part.synthetic && typeof part.text === 'string'
              ? [part.text]
              : [],
          )
          .join('\n')
          .trim()
      }
    }
    const message = db
      .prepare(
        `SELECT id,data FROM message WHERE session_id=? AND time_updated>=?
      ORDER BY time_created DESC,id DESC LIMIT 1`,
      )
      .get(id, since)
    if (!message) return ''
    const data = JSON.parse(String(message.data))
    if (
      data.role !== 'assistant' ||
      data.error ||
      data.finish !== 'stop' ||
      !(data.time?.completed >= since)
    )
      return ''
    const parts = db
      .prepare(
        `SELECT json_extract(data,'$.text') AS text FROM part
      WHERE session_id=? AND message_id=? AND json_extract(data,'$.type')='text'
      AND NOT coalesce(json_extract(data,'$.synthetic'),0) ORDER BY time_created,id`,
      )
      .all(id, String(message.id))
    return parts
      .map((p) => p.text)
      .join('\n')
      .trim()
  } catch {
    return ''
  } finally {
    db?.close()
  }
}
