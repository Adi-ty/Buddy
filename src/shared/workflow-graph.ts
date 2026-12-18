import { sessionOwner, type WorkflowStep } from './workflows'

// Plans saved before explicit connections used the previous step as their input.
export function inputs(step: WorkflowStep, index: number) {
  return step.after ?? (index ? [index - 1] : [])
}

export function graphFor(steps: WorkflowStep[]) {
  const parents = steps.map(inputs)
  const order: number[] = []
  const visiting = new Set<number>()
  const ancestors = steps.map(() => new Set<number>())
  const visit = (i: number) => {
    if (visiting.has(i)) throw Error('Circular connection. Use a bounded loop instead.')
    if (order.includes(i)) return
    visiting.add(i)
    const refs = parents[i]!
    if (!Array.isArray(refs) || new Set(refs).size !== refs.length)
      throw Error('Choose unique step connections.')
    for (const j of refs) {
      if (!Number.isInteger(j) || !steps[j]) throw Error('Connection to an unknown step.')
      visit(j)
      ancestors[i]!.add(j)
      for (const k of ancestors[j]!) ancestors[i]!.add(k)
    }
    visiting.delete(i)
    order.push(i)
  }
  steps.forEach((_, i) => visit(i))
  const loops = new Map<number, { target: number; path: number[] }>()
  const waits = parents.map((refs) => new Set(refs))
  let issue = ''
  const owners = new Map<string, number[]>()
  for (const i of order) {
    const step = steps[i]!
    const owner = sessionOwner(steps, i)
    const ref = Number(step.target.slice(5))
    if (owner === undefined || (owner !== i && !ancestors[i]!.has(ref)))
      issue ||= 'Step ' + (i + 1) + ' must be connected to the session it resumes.'
    if (step.observe && parents[i]!.length)
      issue ||= 'Only starting steps can watch an active turn.'
    if (owner !== undefined) {
      const target = steps[owner]!.target
      const key = target.startsWith('new:') ? 'step:' + owner : target
      const earlier = owners.get(key) ?? []
      if (target && earlier.some((j) => !ancestors[i]!.has(j)))
        issue ||= 'Parallel steps need separate sessions. Connect them to reuse a session.'
      owners.set(key, [...earlier, i])
    }
    if (!step.retries) continue
    const target = step.returnTo ?? i - 1
    if (!ancestors[i]!.has(target)) {
      issue ||= 'Choose an upstream loop destination for step ' + (i + 1) + '.'
      continue
    }
    if (!step.repeat && steps[target]!.retries && !steps[target]!.repeat)
      issue ||=
        'Return findings to an implementation step instead of the review in step ' +
        (target + 1) +
        '.'
    const path = order.filter(
      (j) => (j === target || ancestors[j]!.has(target)) && (j === i || ancestors[i]!.has(j)),
    )
    loops.set(i, { target, path })
    // Prevent consumers outside a loop from seeing a provisional answer.
    parents.forEach((refs, j) => {
      if (!path.includes(j) && refs.some((k) => path.includes(k))) waits[j]!.add(i)
    })
  }
  const scheduled = new Set<number>()
  while (scheduled.size < steps.length) {
    const ready = order.find(
      (i) => !scheduled.has(i) && [...waits[i]!].every((j) => scheduled.has(j)),
    )
    if (ready === undefined) {
      issue ||= 'Overlapping loops would wait on each other. Join branches before looping.'
      break
    }
    scheduled.add(ready)
  }
  const layers: number[] = []
  for (const i of order) layers[i] = Math.max(0, ...parents[i]!.map((j) => layers[j]! + 1))
  return { parents, order, ancestors, loops, waits, layers, issue }
}

export function removeStep(steps: WorkflowStep[], index: number) {
  const shift = (n: number) => (n > index ? n - 1 : n)
  return steps.flatMap((step, i) => {
    if (i === index) return []
    const after = inputs(step, i)
      .filter((j) => j !== index)
      .map(shift)
    const next = { ...step, after }
    if (step.target.startsWith('step:')) {
      const ref = Number(step.target.slice(5))
      next.target = ref === index ? '' : 'step:' + shift(ref)
    }
    if (step.retries) {
      const target = step.returnTo ?? i - 1
      if (target === index) {
        next.retries = 0
        next.returnTo = undefined
      } else next.returnTo = shift(target)
    }
    return [next]
  })
}
