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
    await clickSelector(dashboard, 'a[href="/workflows"]')
    await until(
      () =>
        js(
          dashboard,
          `!!document.querySelector('select[aria-label="Project"] option[value="add"]')&&!document.querySelector('fieldset').disabled`,
        ),
      'inline project selector',
    )
    await js(
      dashboard,
      `(()=>{const select=document.querySelector('select[aria-label="Project"]');select.value="add";select.dispatchEvent(new Event("change",{bubbles:true}))})()`,
    )
    await until(
      () => js(dashboard, `window.buddy.memory.projects().then(p=>p.length===1)`),
      'registered local project',
    )
    project = await js(dashboard, 'window.buddy.memory.projects().then(p=>p[0])')
  } finally {
    dialog.showOpenDialog = oldDialog
  }
  assert.equal(project.capture, false)
  assert.equal((await js(dashboard, 'window.buddy.memory.searchStatus()')).enabled, false)
  await until(
    () =>
      js(
        dashboard,
        `!!document.querySelector('textarea[aria-label="Prompt for step 1"]') && !document.querySelector('fieldset').disabled`,
      ),
    'workflow page',
  )
  await click(dashboard, 'Add review loop')
  await until(
    () =>
      js(
        dashboard,
        `document.querySelector('[aria-label="Prompt for step 1"]') && document.body.textContent.includes('Step 1') && document.querySelector('[data-workflow-issue]')?.textContent.toLowerCase().includes('prompt')`,
      ),
    'focus the missing prompt before starting the review',
  )
  await click(dashboard, 'Save template')
  await until(
    () =>
      js(
        dashboard,
        `document.body.textContent.includes('Template saved') && !document.querySelector('fieldset').disabled`,
      ),
    'incomplete template stays editable',
  )
  const template = await js(dashboard, "window.buddy.workflow('status')")
  assert.equal(template.phase, 'draft')
  const seed = await js(
    dashboard,
    `window.buddy.memory.save({projectId:'${project.id}',title:'Memory search and review',body:'Use local indexes for search and review.',kind:'decision'})`,
  )
  await clickSelector(dashboard, '[aria-label="Include project memory"]')
  await clickSelector(dashboard, '[aria-label="Suggest memories for step 1"]')
  await js(
    dashboard,
    `(()=>{const input=document.querySelector('textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,'Add local memory search to the session list.');input.dispatchEvent(new Event('input',{bubbles:true}));})()`,
  )
  await js(
    dashboard,
    `(() => {
    const toggle = document.querySelector('input[aria-label="Interactive session for step 1"]')
    if (!toggle?.checked) throw Error('Codex should default to interactive mode')
    toggle.click()
  })()`,
  )
  await clickSelector(dashboard, 'a[href="/integrations"]')
  await until(() => js(dashboard, "!document.querySelector('[data-workflow-node]')"), 'left editor')
  await clickSelector(dashboard, 'a[href="/workflows"]')
  await until(
    () =>
      js(
        dashboard,
        `document.querySelector('textarea')?.value.startsWith('Add local memory') && !document.querySelector('fieldset').disabled`,
      ),
    'unsaved edits survive navigation',
  )
  await clickSelector(dashboard, 'a[href="/history"]')
  await clickSelector(dashboard, '.session-inspector a[href="/workflows"]')
  await clickSelector(dashboard, 'dialog[open] button:first-child')
  await until(
    () =>
      js(
        dashboard,
        `!document.querySelector('dialog[open]') && document.querySelector('textarea')?.value.startsWith('Add local memory')`,
      ),
    'cancel replacing an unsaved workflow from history',
  )
  await clickSelector(dashboard, '[data-workflow-node="1"]')
  await until(
    () => js(dashboard, 'document.querySelectorAll("[data-workflow-node]").length===2'),
    'two connected steps',
  )
  assert.equal(
    await js(dashboard, `document.querySelector('select[aria-label="Review retries"]').value`),
    '2',
  )
  await new Promise((resolve) => setTimeout(resolve, 250))
  writeFileSync(
    join(artifacts, 'workflows.png'),
    (await dashboard.webContents.capturePage()).toPNG(),
  )
  // The smoke profile owns both executables. Never run a developer's CLI.
  const harnesses = await js(dashboard, 'window.buddy.getSnapshot().then(s=>s.harnesses)')
  for (const [id, command] of [
    ['codex', 'codex'],
    ['claude-code', 'claude'],
  ]) {
    const path = join(profile, 'bin', command)
    assert.equal(harnesses.find((h) => h.id === id).executablePath, path)
    const uuid =
      id === 'codex'
        ? '12345678-1234-1234-1234-123456789abc'
        : 'abcdef00-1234-1234-1234-123456789abc'
    writeFileSync(
      path,
      id === 'codex'
        ? `#!/bin/sh
input=$(cat)
case "$input" in *"Use local indexes"*) ;; *) exit 2 ;; esac
case "$input" in
  *"Missing test"*) test "$2" = resume || exit 1; reply=Fixed ;;
  *"Add local memory search"*) reply='Implemented\\nBUDDY_MEMORY: The index stays on disk to support offline use.' ;;
  *) exit 1 ;;
esac
echo '{"type":"thread.started","thread_id":"${uuid}"}'
printf '%s\\n' '{"type":"item.completed","item":{"type":"agent_message","text":"'"$reply"'"}}'
echo '{"type":"turn.completed"}'
`
        : `#!/bin/sh
input=$(cat)
case "$input" in *"Use local indexes"*) ;; *) exit 2 ;; esac
case "$input" in
  *Fixed*) test "$5" = --resume || exit 1; reply="BUDDY_REVIEW: APPROVED" ;;
  *Implemented*) reply="BUDDY_REVIEW: FINDINGS\\nMissing test" ;;
  *) exit 1 ;;
esac
printf '%s\\n' '{"type":"result","subtype":"success","session_id":"${uuid}","result":"'"$reply"'"}'
`,
    )
  }
  // Exercise background mode with disposable CLIs even when hooks are installed.
  await js(
    dashboard,
    `(() => {
    const toggle = document.querySelector('input[aria-label="Interactive session for step 2"]')
    if (!toggle?.checked) throw Error('Claude review should default to interactive mode')
    toggle.click()
  })()`,
  )
  await click(dashboard, 'Update template')
  await until(
    () =>
      js(
        dashboard,
        `document.body.textContent.includes('Template saved') && !document.querySelector('fieldset').disabled`,
      ),
    'updated template',
  )
  const savedPlan = await js(dashboard, "window.buddy.workflow('status')")
  assert.equal(savedPlan.id, template.id)
  assert.equal(savedPlan.plan.steps[1].interactive, false)
  await click(dashboard, 'Run workflow')
  await until(
    () =>
      js(
        dashboard,
        `window.buddy.workflow('status').then(s=>s?.phase==='complete'||s?.phase==='failed'||s?.phase==='review')`,
      ),
    'workflow run',
  )
  const run = await js(dashboard, `window.buddy.workflow('status')`)
  assert(!run.plan.steps[1].prompt.startsWith('/'))
  assert.equal(run.phase, 'complete', JSON.stringify(run))
  assert.notEqual(run.id, template.id)
  assert.equal(run.results[0].saved, true)
  const notes = await js(
    dashboard,
    `window.buddy.memory.search({projectId:'${project.id}',query:'offline'})`,
  )
  assert.equal(notes.items[0].confirmed, false)
  assert.deepEqual(
    run.results.map((r) => r.index),
    [0, 1, 0, 1],
  )
  await until(
    () => js(dashboard, `document.body.textContent.includes('Clear run')`),
    'workflow complete',
  )
  await click(dashboard, 'Run log')
  await until(
    () => js(dashboard, `document.querySelectorAll('details').length===4`),
    'workflow results',
  )
  // Leave the completed log selected while a second run finishes.
  const other = await js(dashboard, `window.buddy.workflow('start', ${JSON.stringify(run.plan)})`)
  await until(
    () =>
      js(
        dashboard,
        `(() => {
      const picker = document.querySelector('select[aria-label="Saved runs"]')
      return picker?.value === '${run.id}' && Array.from(picker.options).some(option =>
        option.value === '${other.id}' && option.textContent.includes('complete'))
    })()`,
      ),
    'unselected workflow completion in the run picker',
  )
  await js(dashboard, `window.buddy.workflow('clear',undefined,{id:'${other.id}'})`)
  await click(dashboard, 'Clear run')
  await until(
    () => js(dashboard, `!!document.querySelector('[title="Disconnect step 1 → 2"]')`),
    'workflow ready to edit',
  )
  await clickSelector(dashboard, '[title="Disconnect step 1 → 2"]')
  await until(
    () =>
      js(
        dashboard,
        `!document.querySelector('[aria-label="Wait for step 1"]').checked && !document.querySelector('[aria-label="Loop type"]')`,
      ),
    'detached session',
  )
  await clickSelector(dashboard, '[title="Connect step 1 → 2"]')
  await click(dashboard, 'Independent session')
  await until(
    () =>
      js(
        dashboard,
        `document.querySelector('[data-workflow-node="2"]')?.textContent.includes('Independent start')`,
      ),
    'independent session',
  )
  await clickSelector(dashboard, '[aria-label="Wait for step 1"]')
  await clickSelector(dashboard, '[aria-label="Wait for step 2"]')
  await until(
    () =>
      js(
        dashboard,
        `document.querySelector('[data-workflow-node="2"]')?.textContent.includes('After 1, 2')`,
      ),
    'joined session',
  )
  await js(
    dashboard,
    `Promise.all([${JSON.stringify(seed.id)},${JSON.stringify(notes.items[0].id)}].map(id=>window.buddy.memory.forget({projectId:'${project.id}',id})))`,
  )
  await clickSelector(dashboard, 'a[href="/settings"]')
  await until(
    () => js(dashboard, `document.body.textContent.includes('Download & enable')`),
    'semantic search opt in without a network download',
  )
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
    assert.equal((await client.listTools()).tools.length, 4)
    const listed = await client.callTool({ name: 'list_memory_projects', arguments: {} })
    assert.deepEqual(JSON.parse(listed.content[0].text).result, [
      { id: project.id, name: project.name, isDefault: true },
    ])
    const detail = await client.callTool({
      name: 'read_memory_source',
      arguments: { projectId: project.id, id: saved.id },
    })
    assert.equal(JSON.parse(detail.content[0].text).result.source.originalWithheld, true)
    assert(!detail.content[0].text.includes(save.body))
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
    last_assistant_message: 'BUDDY_MEMORY: The remaining work is to check reconnect behavior.',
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
  await click(dashboard, 'All memories')
  await js(
    dashboard,
    `(async()=>{for(let i=0;i<20;i++) await window.buddy.memory.save({projectId:'${project.id}',title:'Decision '+i,body:'Item '+i,kind:'decision'})})()`,
  )
  await clickSelector(dashboard, 'button[aria-label="Refresh memory"]')
  await until(
    () => js(dashboard, "document.querySelectorAll('[data-memory-id]').length===20"),
    'full memory page',
  )
  await clickSelector(dashboard, 'nav[aria-label="Memory pages"] button:last-child')
  await until(
    () => js(dashboard, "document.querySelectorAll('[data-memory-id]').length===1"),
    'last memory page',
  )
  await clickSelector(dashboard, '[data-memory-id]')
  await until(
    () => js(dashboard, `!!document.querySelector('section[aria-label="Memory details"]')`),
    'last note',
  )
  await click(dashboard, 'Forget')
  await until(() => js(dashboard, '!!document.querySelector("dialog[open]")'), 'forget last memory')
  await clickSelector(dashboard, 'dialog button:last-child')
  await until(
    () => js(dashboard, "document.querySelectorAll('[data-memory-id]').length===20"),
    'return to previous page',
  )
  await js(dashboard, `window.buddy.memory.removeProject(${JSON.stringify(project.id)})`)
  await clickSelector(dashboard, 'a[href="/workflows"]')
  await until(
    () =>
      js(
        dashboard,
        `document.querySelector('[data-workflow-issue]')?.textContent.includes('project was removed') && !document.querySelector('[aria-label="Project"]').value`,
      ),
    'removed project requires explicit reconnection',
  )
  await clickSelector(dashboard, 'a[href="/sessions"]')
  console.log(
    'PASS: project memory in Electron, SQLite worker, source-preserving edits, actual stdio MCP retrieval and revocation, deletion, light/dark rendering',
  )
}
