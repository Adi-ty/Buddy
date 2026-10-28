export const MEMORY_KINDS = ['decision', 'convention', 'handoff', 'open-item', 'note'] as const
export type MemoryKind = (typeof MEMORY_KINDS)[number]
export interface MemoryProject {
  id: string
  name: string
  root: string
  capture: boolean
  agentAccess: boolean
  retentionDays: number
  count: number
}
export interface MemoryItem {
  id: string
  projectId: string
  title: string
  body: string
  kind: MemoryKind
  origin: 'user' | 'claude-code'
  confirmed: boolean
  superseded: boolean
  createdAt: number
  updatedAt: number
  revision: number
}
export interface MemoryDetail extends MemoryItem {
  source: { body: string; sessionId: string | null; title: string; at: number }
}
export interface MemoryQuery {
  projectId: string
  query: string
  offset?: number
  kind?: MemoryKind
  includeSuperseded?: boolean
}
export interface MemoryResults {
  items: MemoryItem[]
  total: number
}
export interface MemorySave {
  projectId: string
  id?: string
  revision?: number
  title: string
  body: string
  kind: MemoryKind
  superseded?: boolean
}
export interface MemoryReference {
  projectId: string
  id: string
}
export interface MemorySettings {
  projectId: string
  capture?: boolean
  retentionDays?: number
}
export interface MemoryAPI {
  projects(): Promise<MemoryProject[]>
  addProject(): Promise<MemoryProject | null>
  search(query: MemoryQuery): Promise<MemoryResults>
  read(reference: MemoryReference): Promise<MemoryDetail>
  save(memory: MemorySave): Promise<MemoryItem>
  forget(reference: MemoryReference): Promise<void>
  configure(settings: MemorySettings): Promise<void>
  removeProject(projectId: string): Promise<void>
  copyAgentConfig(projectId: string): Promise<void>
  revokeAgentAccess(projectId: string): Promise<void>
}
