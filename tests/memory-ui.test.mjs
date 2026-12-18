import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { loadSource } from './load-source.mjs'
const { MemoryEntryView } = await loadSource('tests/memory-ui-entry.tsx')
const value = {
  id: 'a',
  projectId: 'p',
  title: 'Build Buddy',
  body: '<script>untrusted</script>',
  kind: 'handoff',
  origin: 'claude-code',
  confirmed: false,
  superseded: false,
  createdAt: Date.now(),
  updatedAt: Date.now(),
  revision: 1,
  source: {
    body: 'Original source',
    sessionId: 's',
    title: 'Claude session handoff',
    at: Date.now(),
  },
}
test('handoff UX distinguishes unconfirmed assistant content and escapes source text', () => {
  const html = renderToStaticMarkup(
    createElement(MemoryEntryView, { value, busy: false, onEdit() {}, onForget() {}, onBack() {} }),
  )
  assert.match(html, /Assistant report · Unconfirmed/)
  assert.match(html, /Review and save/)
  assert.match(html, /Original source/)
  assert.match(html, /&lt;script&gt;/)
  assert.ok(!html.includes('<script>'))
})
test('confirmed memories show provenance without claiming independent verification', () => {
  const html = renderToStaticMarkup(
    createElement(MemoryEntryView, {
      value: { ...value, confirmed: true, superseded: true },
      busy: false,
      onEdit() {},
      onForget() {},
      onBack() {},
    }),
  )
  assert.match(html, /Confirmed by you/)
  assert.match(html, /Superseded/)
  assert.ok(!html.includes('Verified outcome'))
})
