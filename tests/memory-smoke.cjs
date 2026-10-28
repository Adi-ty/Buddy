const assert = require('node:assert/strict')
const { join } = require('node:path')
const { mkdirSync, writeFileSync } = require('node:fs')

module.exports = async function memorySmoke({
  dashboard,
  profile,
  artifacts,
  dialog,
  clipboard,
  nativeTheme,
  js,
  click,
  clickSelector,
  until,
}) {
  const root = join(profile, 'memory-project')
  mkdirSync(root)
  const oldDialog = dialog.showOpenDialog
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [root] })
  let project
  try {
    project = await js(dashboard, 'window.buddy.memory.addProject()')
  } finally {
    dialog.showOpenDialog = oldDialog
  }
  assert.equal(project.capture, false)
  await clickSelector(dashboard, 'a[href="/memory"]')
  await until(
    () => js(dashboard, `document.body.textContent.includes('Save context for the next session')`),
    'empty project memory',
  )
  for (const theme of ['dark', 'light']) {
    nativeTheme.themeSource = theme
    await new Promise((resolve) => setTimeout(resolve, 150))
    writeFileSync(
      join(artifacts, `memory-empty-${theme}.png`),
      (await dashboard.webContents.capturePage()).toPNG(),
    )
  }
  const save = {
    projectId: project.id,
    title: 'Use the shared response service',
    body: 'Telegram and Buddy share request validation. Keep ownership checks in main.',
    kind: 'decision',
  }
  const saved = await js(dashboard, `window.buddy.memory.save(${JSON.stringify(save)})`)
  assert.equal(
    (
      await js(
        dashboard,
        `window.buddy.memory.search(${JSON.stringify({ projectId: project.id, query: 'ownership' })})`,
      )
    ).items[0].id,
    saved.id,
  )
  await clickSelector(dashboard, 'button[aria-label="Refresh memory"]')
  await until(
    () => js(dashboard, `document.body.textContent.includes('Use the shared response service')`),
    'memory list',
  )
  for (const theme of ['dark', 'light']) {
    nativeTheme.themeSource = theme
    await new Promise((resolve) => setTimeout(resolve, 150))
    writeFileSync(
      join(artifacts, `memory-${theme}.png`),
      (await dashboard.webContents.capturePage()).toPNG(),
    )
  }
  await clickSelector(dashboard, `[data-memory-id="${saved.id}"]`)
  await until(
    () => js(dashboard, `document.body.textContent.includes('Original source')`),
    'memory detail',
  )
  assert(await js(dashboard, `document.body.textContent.includes('Confirmed by you')`))
  await click(dashboard, 'Edit memory')
  await until(() => js(dashboard, '!!document.querySelector("textarea")'), 'memory editor')
  await js(
    dashboard,
    `(()=>{const input=document.querySelector('textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,'Updated ownership decision.');input.dispatchEvent(new Event('input',{bubbles:true}));})()`,
  )
  await click(dashboard, 'Save memory')
  await until(
    () =>
      js(
        dashboard,
        `document.body.textContent.includes('Updated ownership decision.')&&!document.querySelector('textarea')`,
      ),
    'memory saved',
  )
  assert.equal(
    (
      await js(
        dashboard,
        `window.buddy.memory.read(${JSON.stringify({ projectId: project.id, id: saved.id })})`,
      )
    ).source.body,
    save.body,
  )
  await click(dashboard, 'All memories')
  await click(dashboard, 'Use in your agent')
  await click(dashboard, 'Copy MCP configuration')
  await until(
    () => js(dashboard, `document.body.textContent.includes('Read access allowed')`),
    'agent read access allowed',
  )
  writeFileSync(
    join(artifacts, 'memory-agent-setup.png'),
    (await dashboard.webContents.capturePage()).toPNG(),
  )
  const config = JSON.parse(clipboard.readText())
  assert(config.mcpServers['buddy-memory'].args[0].endsWith('memory-mcp.js'))
  assert(!clipboard.readText().includes('token'))
  // The actual built MCP process connects to the real Electron worker, using
  // the official client protocol. No model, harness or API token is involved.
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
  const settings = config.mcpServers['buddy-memory']
  const transport = new StdioClientTransport({
    ...settings,
    env: { ...process.env, ...settings.env },
    stderr: 'pipe',
  })
  const client = new Client({ name: 'buddy-smoke', version: '1' })
  try {
    await client.connect(transport)
    assert.equal((await client.listTools()).tools.length, 3)
    const result = await client.callTool({
      name: 'search_project_memory',
      arguments: { query: 'ownership' },
    })
    assert(!result.isError, JSON.stringify(result))
    assert(result.content[0].text.includes(saved.id))
    await click(dashboard, 'Revoke agent access')
    await until(
      () => js(dashboard, '!!document.querySelector("dialog[open]")'),
      'revoke confirmation',
    )
    await clickSelector(dashboard, 'dialog button:last-child')
    await until(
      () => js(dashboard, `!document.body.textContent.includes('Read access allowed')`),
      'agent access revoked',
    )
    assert.equal(
      (await client.callTool({ name: 'search_project_memory', arguments: { query: 'ownership' } }))
        .isError,
      true,
    )
  } finally {
    await client.close()
  }
  await clickSelector(dashboard, `[data-memory-id="${saved.id}"]`)
  await until(
    () => js(dashboard, `!!document.querySelector('section[aria-label="Memory details"]')`),
    'memory detail reopened',
  )
  await click(dashboard, 'Forget')
  await until(
    () => js(dashboard, '!!document.querySelector("dialog[open]")'),
    'forget confirmation',
  )
  await clickSelector(dashboard, 'dialog button:last-child')
  await until(
    async () =>
      (
        await js(
          dashboard,
          `window.buddy.memory.search(${JSON.stringify({ projectId: project.id, query: '' })})`,
        )
      ).total === 0,
    'forgotten memory',
  )
  // Exercise the shipped hook capture helper against the actual memory socket.
  const { captureMemory } = await import('../integrations/memory-capture.mjs')
  const hook = {
    hook_event_name: 'Stop',
    session_id: 'memory-smoke-session',
    cwd: root,
    last_assistant_message: 'The remaining work is to check reconnect behavior.',
  }
  await captureMemory(join(profile, 'bridge.json'), 'claude-code', hook, Date.now())
  assert.equal(
    (
      await js(
        dashboard,
        `window.buddy.memory.search(${JSON.stringify({ projectId: project.id, query: '' })})`,
      )
    ).total,
    0,
  )
  await clickSelector(dashboard, 'input[role="switch"]')
  await until(() => js(dashboard, '!!document.querySelector("dialog[open]")'), 'capture consent')
  await clickSelector(dashboard, 'dialog button:last-child')
  await until(
    () => js(dashboard, `document.querySelector('input[role="switch"]')?.checked`),
    'project capture enabled',
  )
  await captureMemory(join(profile, 'bridge.json'), 'claude-code', hook, Date.now())
  let captured
  await until(async () => {
    captured = await js(
      dashboard,
      `window.buddy.memory.search(${JSON.stringify({ projectId: project.id, query: 'reconnect' })})`,
    )
    return captured.total === 1
  }, 'opted-in final reply captured')
  assert.equal(captured.items[0].confirmed, false)
  await clickSelector(dashboard, 'input[role="switch"]')
  await until(
    () => js(dashboard, `!document.querySelector('input[role="switch"]')?.checked`),
    'project capture disabled',
  )
  await captureMemory(
    join(profile, 'bridge.json'),
    'claude-code',
    { ...hook, last_assistant_message: 'This paused reply must not be saved.' },
    Date.now(),
  )
  assert.equal(
    (
      await js(
        dashboard,
        `window.buddy.memory.search(${JSON.stringify({ projectId: project.id, query: 'paused' })})`,
      )
    ).total,
    0,
  )
  await clickSelector(dashboard, 'button[aria-label="Refresh memory"]')
  await until(
    () => js(dashboard, `!!document.querySelector('[data-memory-id="${captured.items[0].id}"]')`),
    'captured handoff visible',
  )
  await clickSelector(dashboard, `[data-memory-id="${captured.items[0].id}"]`)
  await until(
    () => js(dashboard, `document.body.textContent.includes('Assistant report · Unconfirmed')`),
    'unconfirmed handoff label',
  )
  writeFileSync(
    join(artifacts, 'memory-handoff.png'),
    (await dashboard.webContents.capturePage()).toPNG(),
  )
  await js(dashboard, `window.buddy.memory.removeProject(${JSON.stringify(project.id)})`)
  await clickSelector(dashboard, 'a[href="/sessions"]')
  console.log(
    'PASS: project memory in Electron, SQLite worker, source-preserving edits, actual stdio MCP retrieval and revocation, deletion, light/dark rendering',
  )
}
