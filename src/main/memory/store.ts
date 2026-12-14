import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, sep } from 'node:path'
import { sensitive } from '../../../integrations/memory-capture.mjs'
import { DatabaseSync } from 'node:sqlite'
import { getLoadablePath } from 'sqlite-vec'
import { EMBEDDING_MODEL, vectorBytes } from './model'
import { fuseRanks, queryTerms } from './retrieval'
import {
  MEMORY_KINDS,
  type MemoryDetail,
  type MemoryItem,
  type MemoryProject,
  type MemoryResults,
} from '../../shared/memory'

const MAX_ITEMS = 10_000
const MAX_BYTES = 50 * 1024 * 1024
const DAY = 86_400_000
const token = () => randomBytes(32).toString('hex')
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid memory request.')
  return value as Record<string, unknown>
}
export function text(value: unknown, name: string, max = 256): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /\u0000/.test(value))
    throw new Error(`Invalid ${name}.`)
  return value.trim()
}
export function within(root: string, path: string): boolean {
  const child = relative(root, path)
  return child === '' || (!isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`))
}
const sameToken = (a: unknown, b: unknown) =>
  typeof a === 'string' &&
  typeof b === 'string' &&
  /^[a-f0-9]{64}$/.test(a) &&
  a.length === b.length &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b))
const select = `SELECT memories.id, project_id AS projectId, memories.title, memories.body, kind, origin, confirmed, superseded, created_at AS createdAt, updated_at AS updatedAt, revision FROM memories`
function item(row: Record<string, unknown>): MemoryItem {
  return {
    ...row,
    confirmed: !!row.confirmed,
    superseded: !!row.superseded,
  } as unknown as MemoryItem
}

// Only constructed in the memory worker in production. No SQL or filesystem
// paths are accepted from MCP; every read has an explicit authorized project.
export class MemoryStore {
  private db: DatabaseSync
  private closed = false
  private vectorsAvailable = false
  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path, { timeout: 1000, allowExtension: true })
    try {
      this.db.loadExtension(getLoadablePath().replace('app.asar/', 'app.asar.unpacked/'))
      this.vectorsAvailable = true
    } catch {
      /* Keyword search remains usable when the native extension is unavailable. */
    }
    this.db.enableLoadExtension(false)
    // Check the complete live note before ranking or slicing excerpts.
    this.db.function('shareable', { deterministic: true }, (title, body) =>
      Number(!sensitive(String(title)) && !sensitive(String(body))),
    )
    chmodSync(path, 0o600)
    this.db.exec(
      'PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA journal_mode=DELETE; PRAGMA busy_timeout=1000;',
    )
    const version = Number(this.db.prepare('PRAGMA user_version').get()?.user_version)
    if (version > 3) {
      this.db.close()
      throw new Error('Memory was created by a newer Buddy version.')
    }
    if (!version)
      this.db.exec(`
      BEGIN;
      CREATE TABLE projects(id TEXT PRIMARY KEY, root TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
        capture INTEGER NOT NULL DEFAULT 0, capture_token TEXT NOT NULL, capture_since INTEGER NOT NULL,
        retention_days INTEGER NOT NULL DEFAULT 30, agent_token TEXT);
      CREATE TABLE memories(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL, body TEXT NOT NULL, kind TEXT NOT NULL, origin TEXT NOT NULL,
        confirmed INTEGER NOT NULL, superseded INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1);
      CREATE INDEX memory_project_date ON memories(project_id, updated_at DESC, id);
      CREATE TABLE sources(memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
        body TEXT NOT NULL, session_id TEXT, title TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE receipts(project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        event_hash TEXT NOT NULL, memory_id TEXT, at INTEGER NOT NULL, PRIMARY KEY(project_id,event_hash));
      CREATE VIRTUAL TABLE memory_search USING fts5(title, body, content='memories', content_rowid='rowid', tokenize='unicode61');
      CREATE TRIGGER memory_insert AFTER INSERT ON memories BEGIN
        INSERT INTO memory_search(rowid,title,body) VALUES(new.rowid,new.title,new.body); END;
      CREATE TRIGGER memory_delete AFTER DELETE ON memories BEGIN
        INSERT INTO memory_search(memory_search,rowid,title,body) VALUES('delete',old.rowid,old.title,old.body); END;
      CREATE TRIGGER memory_update AFTER UPDATE ON memories BEGIN
        INSERT INTO memory_search(memory_search,rowid,title,body) VALUES('delete',old.rowid,old.title,old.body);
        INSERT INTO memory_search(rowid,title,body) VALUES(new.rowid,new.title,new.body); END;
      PRAGMA user_version=1;
      COMMIT;`)
    if (version < 2)
      this.db.exec(`
      BEGIN;
      CREATE TABLE memory_chunks(id INTEGER PRIMARY KEY, memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL, model TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL,
        heading TEXT NOT NULL, body TEXT NOT NULL, vector BLOB NOT NULL);
      CREATE INDEX chunk_memory ON memory_chunks(memory_id);
      CREATE TABLE memory_indexed(memory_id TEXT PRIMARY KEY REFERENCES memories(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL, model TEXT NOT NULL);
      CREATE VIRTUAL TABLE chunk_search USING fts5(heading,body,content='memory_chunks',content_rowid='id',tokenize='unicode61');
      CREATE TRIGGER chunk_insert AFTER INSERT ON memory_chunks BEGIN
        INSERT INTO chunk_search(rowid,heading,body) VALUES(new.id,new.heading,new.body); END;
      CREATE TRIGGER chunk_delete AFTER DELETE ON memory_chunks BEGIN
        INSERT INTO chunk_search(chunk_search,rowid,heading,body) VALUES('delete',old.id,old.heading,old.body); END;
      CREATE TRIGGER invalidate_memory_index AFTER UPDATE ON memories BEGIN
        DELETE FROM memory_chunks WHERE memory_id=new.id;
        DELETE FROM memory_indexed WHERE memory_id=new.id; END;
      CREATE TABLE memory_settings(id INTEGER PRIMARY KEY CHECK(id=1), semantic INTEGER NOT NULL DEFAULT 0);
      INSERT INTO memory_settings(id) VALUES(1);
      PRAGMA user_version=2;
      COMMIT;`)
    if (version < 3)
      this.db.exec(`BEGIN;
        ALTER TABLE memory_settings ADD COLUMN agent_token TEXT;
        PRAGMA user_version=3;
        COMMIT;`)
    this.prune()
  }
  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  private project(value: unknown) {
    const id = text(value, 'project', 128)
    const row = this.db.prepare('SELECT * FROM projects WHERE id=?').get(id)
    if (!row) throw new Error('Project not found.')
    return row
  }
  projects(): MemoryProject[] {
    this.prune()
    return this.db
      .prepare(
        `SELECT p.id,p.root,p.name,p.capture,p.retention_days AS retentionDays,
      p.agent_token IS NOT NULL AS agentAccess,
      (SELECT count(*) FROM memories m WHERE m.project_id=p.id) AS count FROM projects p ORDER BY name,root`,
      )
      .all()
      .map(
        (row) =>
          ({
            ...row,
            capture: !!row.capture,
            agentAccess: !!row.agentAccess,
          }) as unknown as MemoryProject,
      )
  }
  addProject(value: unknown): MemoryProject {
    const path = text(value, 'project folder', 4096)
    if (!isAbsolute(path)) throw new Error('Choose an absolute project folder.')
    const root = realpathSync(path)
    if (!statSync(root).isDirectory()) throw new Error('Choose a project folder.')
    const existing = this.projects().find((p) => p.root === root)
    if (existing) return existing
    if (this.projects().some((project) => within(project.root, root) || within(root, project.root)))
      throw new Error(
        'This folder overlaps an existing memory project. Choose that project instead.',
      )
    if (this.projects().length >= 100) throw new Error('Memory supports up to 100 projects.')
    const id = randomUUID()
    this.db
      .prepare('INSERT INTO projects(id,root,name,capture_token,capture_since) VALUES(?,?,?,?,?)')
      .run(id, root, basename(root) || root, token(), Date.now())
    return this.projects().find((p) => p.id === id)!
  }
  configure(value: unknown): void {
    const p = object(value),
      project = this.project(p.projectId)
    if (p.capture !== undefined && typeof p.capture !== 'boolean')
      throw new Error('Invalid capture setting.')
    if (p.retentionDays !== undefined && ![7, 30, 90].includes(Number(p.retentionDays)))
      throw new Error('Invalid retention period.')
    this.db
      .prepare(
        'UPDATE projects SET capture=?,capture_token=?,capture_since=?,retention_days=? WHERE id=?',
      )
      .run(
        p.capture === undefined ? Number(project.capture) : Number(p.capture),
        p.capture === undefined ? String(project.capture_token) : token(),
        p.capture === undefined ? Number(project.capture_since) : Date.now(),
        p.retentionDays === undefined ? Number(project.retention_days) : Number(p.retentionDays),
        String(project.id),
      )
    this.prune()
  }
  captureGrants() {
    return this.db
      .prepare(
        'SELECT id AS projectId,root,CASE WHEN capture=1 THEN capture_token ELSE NULL END AS token,capture_since AS since FROM projects',
      )
      .all()
  }
  private capacity(body: string, previous?: string): void {
    const row = this.db
      .prepare(
        'SELECT count(*) AS count,coalesce(sum(length(CAST(body AS BLOB))),0) AS bytes FROM memories',
      )
      .get()!
    if (
      (previous === undefined && Number(row.count) >= MAX_ITEMS) ||
      Number(row.bytes) + Buffer.byteLength(body) - Buffer.byteLength(previous ?? '') > MAX_BYTES
    )
      throw new Error('Memory is full. Forget unused memories to make room.')
  }
  save(value: unknown): MemoryItem {
    const p = object(value),
      project = this.project(p.projectId)
    const title = text(p.title, 'title', 200),
      body = text(p.body, 'body', 24000)
    if (!MEMORY_KINDS.includes(p.kind as never)) throw new Error('Invalid memory kind.')
    if (p.superseded !== undefined && typeof p.superseded !== 'boolean')
      throw new Error('Invalid memory state.')
    const id = p.id === undefined ? randomUUID() : text(p.id, 'memory ID', 128)
    const previous = p.id !== undefined ? this.read({ projectId: project.id, id }) : null
    return this.transaction(() => {
      if (previous) {
        const old = previous
        this.capacity(body, old.body)
        if (p.revision !== old.revision)
          throw new Error('This memory changed. Reopen it before saving.')
        this.db
          .prepare(
            'UPDATE memories SET title=?,body=?,kind=?,confirmed=1,superseded=?,updated_at=?,revision=revision+1 WHERE id=? AND project_id=?',
          )
          .run(
            title,
            body,
            String(p.kind),
            Number(p.superseded ?? old.superseded),
            Date.now(),
            id,
            String(project.id),
          )
      } else {
        this.capacity(body)
        const at = Date.now()
        this.db
          .prepare(
            'INSERT INTO memories(id,project_id,title,body,kind,origin,confirmed,created_at,updated_at) VALUES(?,?,?,?,?,?,1,?,?)',
          )
          .run(id, String(project.id), title, body, String(p.kind), 'user', at, at)
        this.db.prepare('INSERT INTO sources VALUES(?,?,?,?,?)').run(id, body, null, title, at)
      }
      return item(
        this.db.prepare(`${select} WHERE id=? AND project_id=?`).get(id, String(project.id))!,
      )
    })
  }
  search(value: unknown): MemoryResults {
    this.prune()
    const p = object(value),
      project = this.project(p.projectId)
    if (typeof p.query !== 'string' || p.query.length > 500) throw new Error('Invalid query.')
    const offset = p.offset ?? 0
    if (!Number.isSafeInteger(offset) || Number(offset) < 0 || Number(offset) > MAX_ITEMS)
      throw new Error('Invalid page.')
    if (p.kind !== undefined && !MEMORY_KINDS.includes(p.kind as never))
      throw new Error('Invalid memory kind.')
    if (p.includeSuperseded !== undefined && typeof p.includeSuperseded !== 'boolean')
      throw new Error('Invalid memory filter.')
    const terms = queryTerms(p.query)
    if (p.query.trim() && !terms.length) return { items: [], total: 0 }
    const match = terms.map((t) => `"${t}"`).join(' OR ')
    const where = `project_id=? ${p.confirmedOnly ? 'AND confirmed=1' : ''} ${p.forAgent ? 'AND shareable(memories.title,memories.body)' : ''} ${p.includeSuperseded ? '' : 'AND superseded=0'} ${p.kind ? 'AND kind=?' : ''} ${match ? 'AND memory_search MATCH ?' : ''}`
    const args = [
      String(project.id),
      ...(p.kind ? [String(p.kind)] : []),
      ...(match ? [match] : []),
    ]
    const join = match ? ' JOIN memory_search ON memory_search.rowid=memories.rowid' : ''
    const total = Number(
      this.db.prepare(`SELECT count(*) AS count FROM memories${join} WHERE ${where}`).get(...args)!
        .count,
    )
    const rows = this.db
      .prepare(
        `${select}${join} WHERE ${where} ORDER BY ${match ? 'bm25(memory_search,4.0,1.0),confirmed DESC,updated_at DESC' : p.kind === 'handoff' ? 'created_at DESC' : 'updated_at DESC'},memories.id LIMIT 20 OFFSET ?`,
      )
      .all(...args, Number(offset))
    return { items: rows.map(item), total }
  }
  read(value: unknown): MemoryDetail {
    this.prune()
    const p = object(value),
      project = this.project(p.projectId),
      id = text(p.id, 'memory ID', 128)
    const row = this.db.prepare(`${select} WHERE id=? AND project_id=?`).get(id, String(project.id))
    if (!row) throw new Error('Memory not found.')
    const source = this.db
      .prepare('SELECT body,session_id AS sessionId,title,at FROM sources WHERE memory_id=?')
      .get(id)!
    return { ...item(row), source: source as unknown as MemoryDetail['source'] }
  }
  capture(value: unknown): MemoryItem | null {
    const p = object(value)
    const project = this.db
      .prepare('SELECT * FROM projects WHERE id=? AND capture=1')
      .get(typeof p.projectId === 'string' ? p.projectId : '')
    if (
      !project ||
      !sameToken(p.token, project.capture_token) ||
      (p.harness !== 'claude-code' && !(p.harness === 'codex' && p.selected === true)) ||
      p.event !== 'Stop' ||
      p.parentId
    )
      return null
    if (
      typeof p.at !== 'number' ||
      p.at < Number(project.capture_since) ||
      p.at < Date.now() - 60_000 ||
      p.at > Date.now() + 5000
    )
      return null
    let cwd: string
    try {
      cwd = realpathSync(text(p.cwd, 'working directory', 4096))
    } catch {
      return null
    }
    if (!within(String(project.root), cwd)) return null
    // The longest enabled root owns nested checkouts; a parent grant may not
    // cross into an explicitly selected nested project's scope.
    const owner = this.projects()
      .filter((x) => within(x.root, cwd))
      .sort((a, b) => b.root.length - a.root.length)[0]
    if (owner?.id !== project.id) return null
    return this.insertHandoff(p, String(project.id))
  }
  workflowNote(value: unknown) {
    const p = object(value)
    const project = this.project(p.projectId)
    return this.insertHandoff({ ...p, at: Date.now() }, String(project.id))
  }
  private insertHandoff(p: Record<string, unknown>, projectId: string) {
    const body = text(p.body, 'body', p.selected ? 600 : 24000),
      title = text(p.title, 'title', 200)
    const sessionId = text(p.sessionId, 'session ID', 128),
      eventId = text(p.eventId, 'event ID', 128)
    if (sensitive(body) || sensitive(title) || sensitive(sessionId)) return null
    const hash = createHash('sha256')
      .update(JSON.stringify([sessionId, eventId]))
      .digest('hex')
    const receipt = this.db
      .prepare('SELECT memory_id FROM receipts WHERE project_id=? AND event_hash=?')
      .get(projectId, hash)
    if (receipt) {
      const row = this.db
        .prepare(`${select} WHERE id=? AND project_id=?`)
        .get(String(receipt.memory_id), projectId)
      return row ? item(row) : null
    }
    this.capacity(body)
    return this.transaction(() => {
      const id = randomUUID()
      this.db
        .prepare(
          'INSERT INTO memories(id,project_id,title,body,kind,origin,confirmed,created_at,updated_at) VALUES(?,?,?,?,?,?,0,?,?)',
        )
        .run(
          id,
          projectId,
          title,
          body,
          'handoff',
          String(p.harness),
          p.at as number,
          p.at as number,
        )
      this.db
        .prepare('INSERT INTO sources VALUES(?,?,?,?,?)')
        .run(id, body, sessionId, title, p.at as number)
      this.db
        .prepare('INSERT INTO receipts VALUES(?,?,?,?)')
        .run(projectId, hash, id, p.at as number)
      // Expired events cannot be ingested. Keeping a bounded replay window is
      // sufficient; forgotten content itself is never retained in tombstones.
      this.db.prepare('DELETE FROM receipts WHERE at<?').run(Date.now() - 120_000)
      return item(this.db.prepare(`${select} WHERE id=?`).get(id)!)
    })
  }
  forget(value: unknown): void {
    const p = object(value)
    this.read(p)
    this.db
      .prepare('DELETE FROM memories WHERE id=? AND project_id=?')
      .run(String(p.id), String(p.projectId))
    this.compact()
  }
  removeProject(value: unknown): void {
    const p = this.project(value)
    this.db.prepare('DELETE FROM projects WHERE id=?').run(String(p.id))
    this.compact()
  }
  private compact(): void {
    // Merge FTS segments so deleted content is removed from the search index,
    // then rebuild the file without free-page copies. Backups remain external.
    this.db.exec(
      "INSERT INTO memory_search(memory_search) VALUES('optimize'); INSERT INTO chunk_search(chunk_search) VALUES('optimize'); VACUUM;",
    )
  }
  private prune(): void {
    const result = this.db
      .prepare(
        `DELETE FROM memories WHERE confirmed=0 AND created_at < ? -
      (SELECT retention_days FROM projects WHERE id=memories.project_id)*?`,
      )
      .run(Date.now(), DAY)
    this.db.prepare('DELETE FROM receipts WHERE at<?').run(Date.now() - 120_000)
    if (Number(result.changes) > 0) this.compact()
  }
  grantAgent(value: unknown): { projectId: string; token: string } {
    if (value === 'all') {
      const credential = token()
      this.db.prepare('UPDATE memory_settings SET agent_token=? WHERE id=1').run(credential)
      return { projectId: 'all', token: credential }
    }
    const p = this.project(value),
      credential = token()
    this.db.prepare('UPDATE projects SET agent_token=? WHERE id=?').run(credential, String(p.id))
    return { projectId: String(p.id), token: credential }
  }
  rollbackAgent(credential: { projectId: string; token: string }): void {
    if (credential.projectId === 'all') {
      this.db
        .prepare('UPDATE memory_settings SET agent_token=NULL WHERE agent_token=?')
        .run(credential.token)
      return
    }
    // A later grant may already have replaced the failed credential.
    this.db
      .prepare('UPDATE projects SET agent_token=NULL WHERE id=? AND agent_token=?')
      .run(credential.projectId, credential.token)
  }
  globalAccess(): boolean {
    return !!this.db
      .prepare('SELECT agent_token IS NOT NULL AS active FROM memory_settings WHERE id=1')
      .get()!.active
  }
  revokeAgent(value: unknown): void {
    if (value === 'all') {
      this.db.exec('UPDATE memory_settings SET agent_token=NULL WHERE id=1')
      return
    }
    const p = this.project(value)
    this.db.prepare('UPDATE projects SET agent_token=NULL WHERE id=?').run(String(p.id))
  }
  authorize(value: unknown): string {
    const p = object(value)
    const scope =
      p.projectId === 'all'
        ? this.db.prepare('SELECT agent_token FROM memory_settings WHERE id=1').get()!
        : this.project(p.projectId)
    if (!sameToken(p.token, scope.agent_token))
      throw new Error('Memory access is not authorized. Reconnect from Buddy.')
    return String(p.projectId)
  }
  agentProjects(value: unknown, cwd: unknown) {
    const scope = this.authorize(value)
    const directory = typeof cwd === 'string' && isAbsolute(cwd) ? cwd : undefined
    const projects = this.projects().filter((p) => scope === 'all' || p.id === scope)
    return projects.map(({ id, name, root }) => ({
      id,
      name,
      isDefault: projects.length === 1 || (!!directory && within(root, directory)),
    }))
  }
  indexStatus() {
    const row = this.db
      .prepare(
        `SELECT count(*) AS total,
      sum(EXISTS(SELECT 1 FROM memory_indexed i WHERE i.memory_id=m.id AND i.revision=m.revision AND i.model=?)) AS indexed
      FROM memories m WHERE superseded=0`,
      )
      .get(EMBEDDING_MODEL.identity)!
    return {
      enabled: !!this.db.prepare('SELECT semantic FROM memory_settings WHERE id=1').get()!.semantic,
      available: this.vectorsAvailable,
      total: Number(row.total),
      indexed: Number(row.indexed ?? 0),
    }
  }
  setSemantic(value: unknown): void {
    if (typeof value !== 'boolean') throw new Error('Invalid search setting.')
    this.db.prepare('UPDATE memory_settings SET semantic=? WHERE id=1').run(Number(value))
  }
  indexNext(): MemoryItem | null {
    this.prune()
    const row = this.db
      .prepare(
        `${select} WHERE superseded=0 AND NOT EXISTS
      (SELECT 1 FROM memory_indexed i WHERE i.memory_id=memories.id AND i.revision=memories.revision AND i.model=?)
      ORDER BY updated_at DESC,id LIMIT 1`,
      )
      .get(EMBEDDING_MODEL.identity)
    return row ? item(row) : null
  }
  commitIndex(value: unknown): boolean {
    this.prune()
    const p = object(value)
    const current = this.db
      .prepare(`${select} WHERE id=? AND revision=? AND superseded=0`)
      .get(text(p.id, 'memory ID', 128), Number(p.revision))
    if (!current) return false
    if (!Array.isArray(p.chunks) || !p.chunks.length || p.chunks.length > 1024)
      throw new Error('Invalid memory chunks.')
    const chunks = p.chunks.map((value: unknown) => {
      const c = object(value)
      if (
        !Number.isSafeInteger(c.start) ||
        !Number.isSafeInteger(c.end) ||
        Number(c.start) < 0 ||
        Number(c.end) <= Number(c.start) ||
        Number(c.end) > String(current.body).length ||
        c.body !== String(current.body).slice(Number(c.start), Number(c.end)) ||
        typeof c.heading !== 'string' ||
        c.heading.length > 256
      )
        throw new Error('Invalid memory chunk.')
      return {
        start: Number(c.start),
        end: Number(c.end),
        heading: c.heading,
        body: String(c.body),
        vector: vectorBytes(c.vector),
      }
    })
    return this.transaction(() => {
      this.db.prepare('DELETE FROM memory_chunks WHERE memory_id=?').run(String(current.id))
      const insert = this.db.prepare(
        'INSERT INTO memory_chunks(memory_id,revision,model,start,end,heading,body,vector) VALUES(?,?,?,?,?,?,?,?)',
      )
      for (const c of chunks)
        insert.run(
          String(current.id),
          Number(current.revision),
          EMBEDDING_MODEL.identity,
          Number(c.start),
          Number(c.end),
          String(c.heading),
          String(c.body),
          c.vector,
        )
      this.db
        .prepare('INSERT OR REPLACE INTO memory_indexed VALUES(?,?,?)')
        .run(String(current.id), Number(current.revision), EMBEDDING_MODEL.identity)
      return true
    })
  }
  retrieve(value: unknown): MemoryResults {
    const p = object(value)
    if (!p.vector || !this.vectorsAvailable) return this.search(p)
    // The normal search validates every filter and also prunes retained reports.
    const fallback = this.search({ ...p, offset: 0 })
    const offset = p.offset ?? 0
    if (!Number.isSafeInteger(offset) || Number(offset) < 0 || Number(offset) > MAX_ITEMS)
      throw new Error('Invalid page.')
    if (!String(p.query).trim() || p.includeSuperseded) return this.search(p)
    const projectId = String(p.projectId)
    const where =
      'm.project_id=? AND m.superseded=0 AND c.revision=m.revision AND c.model=?' +
      (p.confirmedOnly ? ' AND m.confirmed=1' : '') +
      (p.forAgent ? ' AND shareable(m.title,m.body)' : '') +
      (p.kind ? ' AND m.kind=?' : '')
    const args = [projectId, EMBEDDING_MODEL.identity, ...(p.kind ? [String(p.kind)] : [])]
    const candidates = new Map<string, MemoryItem>()
    const collect = (rows: Record<string, unknown>[]) =>
      rows.map((row) => {
        const memory = this.read({ projectId, id: row.memory_id })
        const { source, ...saved } = memory
        const key = `c:${row.id}`
        candidates.set(key, {
          ...saved,
          body: String(row.body),
          excerpt: {
            start: Number(row.start),
            end: Number(row.end),
            heading: String(row.heading),
            sourceAt: source.at,
          },
        })
        return key
      })
    const terms = queryTerms(String(p.query))
    const lexical = terms.length
      ? collect(
          this.db
            .prepare(
              `SELECT c.* FROM memory_chunks c
      JOIN memories m ON m.id=c.memory_id JOIN chunk_search ON chunk_search.rowid=c.id
      WHERE ${where} AND chunk_search MATCH ? ORDER BY bm25(chunk_search,2.0,1.0),c.id LIMIT 30`,
            )
            .all(...args, terms.map((term) => `"${term}"`).join(' OR ')),
        )
      : []
    const semantic =
      p.vector && this.vectorsAvailable
        ? collect(
            this.db
              .prepare(
                `SELECT c.*,
      vec_distance_cosine(c.vector,?) AS distance FROM memory_chunks c JOIN memories m ON m.id=c.memory_id
      WHERE ${where} ORDER BY distance,c.id LIMIT 30`,
              )
              .all(vectorBytes(p.vector), ...args),
          )
        : []
    // Keep unindexed memories and exact title matches discoverable during rebuilds.
    for (const memory of fallback.items) {
      const found = [...candidates].find(([, c]) => c.id === memory.id)
      if (found) {
        if (!lexical.includes(found[0])) lexical.push(found[0])
        continue
      }
      const key = `m:${memory.id}`
      candidates.set(key, memory)
      lexical.push(key)
    }
    const used = new Set<string>(),
      items: MemoryItem[] = []
    for (const key of fuseRanks([lexical, semantic])) {
      const candidate = candidates.get(key)!
      if (used.has(candidate.id)) continue
      used.add(candidate.id)
      items.push(candidate)
    }
    return { items: items.slice(Number(offset), Number(offset) + 20), total: items.length }
  }
  close(): void {
    if (!this.closed) {
      this.closed = true
      this.db.close()
    }
  }
}
