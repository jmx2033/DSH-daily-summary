// 运行：node client-test.mjs；只执行真实 client 源码，不启动 Host 或生产命令。
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import test from 'node:test'

const source = await readFile(new URL('./client.js', import.meta.url), 'utf8')
const settings = (extra = {}) => ({
  ok: true,
  timeRaw: '23:30:00',
  targetSessionId: null,
  logFile: null,
  includeArchived: true,
  candidates: [],
  reminders: [],
  tuning: {
    values: { snippetChars: 100 },
    defaults: { snippetChars: 100 },
    ranges: { snippetChars: { min: 20, max: 2000, step: 1 } },
    overridden: [],
  },
  ...extra,
})
const envelope = (value) => ({
  ok: true,
  value: { result: { kind: 'success', text: JSON.stringify(value) } },
})
const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const tick = () => new Promise((resolve) => setImmediate(resolve))

function setup(execute, { sessionId = 'session-a', channel = true } = {}) {
  let definition, cursor = 0, component, tree, mounted = true, lateUpdates = 0
  const hooks = [], pending = [], slots = new Map(), calls = []
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState(initial) {
      const index = cursor++
      if (!(index in hooks)) hooks[index] = typeof initial === 'function' ? initial() : initial
      return [hooks[index], (value) => {
        if (!mounted) lateUpdates++
        hooks[index] = typeof value === 'function' ? value(hooks[index]) : value
      }]
    },
    useRef(initial) {
      const index = cursor++
      if (!(index in hooks)) hooks[index] = { current: initial }
      return hooks[index]
    },
    useEffect(effect, deps) {
      const index = cursor++, previous = hooks[index]
      if (!previous || !deps || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
        pending.push(() => {
          previous?.cleanup?.()
          hooks[index] = { deps, cleanup: effect() }
        })
      }
    },
  }
  vm.runInNewContext(source, {
    navigator: { language: 'zh-CN' },
    window: { __ModuleLoader__: { load: (value) => { definition = value } } },
  }, { filename: 'client.js' })
  const plugin = definition.factory((name) => {
    assert.equal(name, 'react')
    return React
  })
  plugin.apply({
    get: (name) => name === 'uiSession' ? { current: { getSnapshot: () => ({ key: sessionId }) } } : undefined,
    remote: channel ? { commands: { execute(...args) { calls.push(args); return execute(...args) } } } : {},
    slots: {
      inject: (_slot, register) => register(),
      register: (spec, value) => slots.set(spec.name, value),
    },
  })
  const api = {
    calls,
    mount(slot = 'settings.section') { component = slots.get(slot); return api.render() },
    render() {
      cursor = 0
      tree = component()
      for (const effect of pending.splice(0)) effect()
      return tree
    },
    async flush() { await tick(); return api.render() },
    nodes(predicate) {
      const result = []
      const visit = (node) => {
        if (!node || typeof node !== 'object') return
        if (predicate(node)) result.push(node)
        node.children?.forEach(visit)
      }
      visit(tree)
      return result
    },
    button(label) { return api.nodes((node) => node.type === 'button' && node.children.includes(label))[0] },
    text() {
      const collect = (node) => typeof node === 'object' && node !== null
        ? (node.children || []).map(collect).join(' ') : String(node ?? '')
      return collect(tree)
    },
    unmount() { mounted = false; hooks.forEach((hook) => hook?.cleanup?.()) },
    get lateUpdates() { return lateUpdates },
  }
  return api
}

for (const [name, options, execute, message] of [
  ['missing session', { sessionId: null }, () => envelope(settings()), /选一个对话/],
  ['missing channel', { channel: false }, () => envelope(settings()), /命令通道不可用/],
  ['synchronous execute throw', {}, () => { throw new Error('sync execute failed') }, /sync execute failed/],
]) {
  test(`load turns ${name} into a displayed rejection`, async () => {
    const ui = setup(execute, options)
    assert.doesNotThrow(() => ui.mount())
    await ui.flush()
    assert.match(ui.text(), message)
    assert.ok(ui.button('重试'), 'failed loading must offer retry')
  })
}

for (const [name, value, message] of [
  ['business failure', settings({ ok: false, error: 'business failed' }), /business failed/],
  ['report errors', settings({ report: { errors: ['reminder update failed'] } }), /reminder update failed/],
  ['report persistence failure', settings({ report: { persisted: false } }), /保存|写入|persist/i],
  ['report failure', settings({ report: { ok: false, error: 'schedule unavailable' } }), /schedule unavailable/],
  ['null', null, /结构|格式|payload/i],
  ['empty object', {}, /结构|格式|payload/i],
]) {
  test(`load rejects ${name} without adopting defaults`, async () => {
    const ui = setup(() => envelope(value))
    ui.mount()
    await ui.flush()
    assert.ok(ui.button('重试'), 'invalid payload must render failure and retry')
    assert.match(ui.text(), message)
    assert.equal(ui.button('保存'), undefined)
  })
}

for (const [name, result] of [
  ['transport error', { ok: false, error: { code: 'REMOTE_FAILED' } }],
  ['unregistered command', { ok: true }],
  ['command error', { ok: true, value: { result: { kind: 'error', text: 'command failed' } } }],
  ['invalid JSON', { ok: true, value: { result: { kind: 'success', text: '{' } } }],
]) {
  test(`load offers retry for ${name}`, async () => {
    const ui = setup(() => result)
    ui.mount()
    await ui.flush()
    assert.ok(ui.button('重试'))
    assert.equal(ui.button('保存'), undefined)
  })
}

test('retry uses the same settings command and can recover', async () => {
  let attempts = 0
  const ui = setup(() => ++attempts === 1 ? Promise.reject(new Error('offline')) : envelope(settings()))
  ui.mount()
  await ui.flush()
  assert.match(ui.text(), /offline/)
  assert.ok(ui.button('重试'))
  ui.button('重试').props.onClick()
  ui.render()
  await ui.flush()
  assert.ok(ui.button('保存'))
  assert.equal(attempts, 2)
  assert.deepEqual(ui.calls.map((call) => call[1]), ['/daily-summary-settings', '/daily-summary-settings'])
})

test('save preserves the command order and only writes changed tuning', async () => {
  const ui = setup(() => envelope(settings()))
  ui.mount()
  await ui.flush()
  ui.nodes((node) => node.type === 'input' && node.props.type === 'number')[0].props.onChange({ target: { value: '120' } })
  ui.render()
  ui.button('保存').props.onClick()
  await ui.flush()
  assert.deepEqual(ui.calls.map((call) => call[1]), [
    '/daily-summary-settings', '/daily-summary-settings time 23:30',
    '/daily-summary-settings target auto', '/daily-summary-settings log auto',
    '/daily-summary-settings archived on', '/daily-summary-settings tuning snippetChars 120',
  ])
  assert.match(ui.text(), /已保存/)
  assert.equal(ui.button('保存').props.disabled, false)
})

for (const [name, response, message] of [
  ['sync exception', () => { throw new Error('sync save failed') }, /sync save failed/],
  ['async exception', () => Promise.reject(new Error('async save failed')), /async save failed/],
  ['business failure', () => envelope(settings({ ok: false, error: 'cannot save' })), /cannot save/],
  ['partial failure', () => envelope(settings({ report: { errors: ['partial write failed'], persisted: false } })), /partial write failed/],
  ['invalid payload', () => envelope({}), /结构|格式|payload/i],
]) {
  test(`save releases busy and stops later writes on ${name}`, async () => {
    let count = 0
    const ui = setup(() => ++count === 1 ? envelope(settings()) : response())
    ui.mount()
    await ui.flush()
    assert.doesNotThrow(() => ui.button('保存').props.onClick())
    await ui.flush()
    assert.equal(ui.button('保存').props.disabled, false)
    assert.match(ui.text(), /保存失败/)
    assert.match(ui.text(), message)
    assert.equal(count, 2, 'later commands must stop after a failed write')
  })
}

test('all editable controls stay disabled until save settles', async () => {
  const pending = deferred()
  let count = 0
  const ui = setup(() => ++count === 1 ? envelope(settings()) : pending.promise)
  ui.mount()
  await ui.flush()
  ui.button('保存').props.onClick()
  await ui.flush()
  const controls = ui.nodes((node) => ['input', 'select', 'button'].includes(node.type))
  assert.ok(controls.length >= 10)
  assert.ok(controls.every((node) => node.props.disabled === true), 'save must protect every editable control')
  pending.resolve(envelope(settings()))
  await ui.flush()
  assert.ok(ui.nodes((node) => ['input', 'select', 'button'].includes(node.type)).every((node) => !node.props.disabled))
})

for (const rejected of [false, true]) {
  test(`save does not set state after unmount (${rejected ? 'reject' : 'resolve'})`, async () => {
    const pending = deferred()
    let count = 0
    const ui = setup(() => ++count === 1 ? envelope(settings()) : pending.promise)
    ui.mount()
    await ui.flush()
    ui.button('保存').props.onClick()
    await tick()
    ui.unmount()
    if (rejected) pending.reject(new Error('late save failure'))
    else pending.resolve(envelope(settings()))
    await tick()
    assert.equal(ui.lateUpdates, 0)
  })
}

test('load does not set state after unmount', async () => {
  const pending = deferred()
  const ui = setup(() => pending.promise)
  ui.mount()
  ui.unmount()
  pending.resolve(envelope(settings()))
  await tick()
  assert.equal(ui.lateUpdates, 0)
})

for (const rejected of [false, true]) {
  test(`bar deduplicates inflight requests and allows manual rerun after ${rejected ? 'failure' : 'success'}`, async () => {
    const first = deferred()
    const ui = setup(() => ui.calls.length === 1 ? first.promise : { ok: true, value: { result: { kind: 'success' } } })
    ui.mount('sidebar.footer.action')
    const click = ui.nodes((node) => node.type === 'button')[0].props.onClick
    click()
    click()
    await tick()
    assert.equal(ui.calls.length, 1)
    if (rejected) first.reject(new Error('generate failed'))
    else first.resolve({ ok: true, value: { result: { kind: 'success' } } })
    await ui.flush()
    assert.match(ui.text(), rejected ? /generate failed/ : /已触发/)
    ui.nodes((node) => node.type === 'button')[0].props.onClick()
    await ui.flush()
    assert.equal(ui.calls.length, 2)
    assert.ok(ui.calls.every((call) => call[1] === '/daily-summary'))
  })
}
