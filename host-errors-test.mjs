// Host 错误路径回归：不连接真实服务，全部可变路径隔离到临时目录。
// 运行：node host-errors-test.mjs
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { apply } from './index.js'

const root = await mkdtemp(path.join(tmpdir(), 'ds-host-errors-'))
const tests = []
const check = (name, fn) => tests.push({ name, fn })
const dayStart = new Date(2026, 11, 13).getTime()
const message = (text, extra = {}) => ({
  type: 'user/message', data: { content: [{ type: 'text', text }] }, ...extra,
})
const validEvent = () => message('合法事件', { time: dayStart + 60_000 })

function emptySchedule(overrides = {}) {
  return {
    async catalog() { return [] },
    async list() { return [] },
    async update() { return {} },
    async create() { return { id: 'isolated-created' } },
    async delete() { return {} },
    ...overrides,
  }
}

function queryFor(events, titleFailure = false) {
  const header = { id: 'isolated-session', cwd: root, createdAt: dayStart }
  return {
    async filterSessions() { return [{ header }] },
    async readSession() { return { session: header, events } },
    async readTitleSnapshots() {
      if (titleFailure) throw new Error('title query denied')
      return []
    },
  }
}

async function fixture(name, { blocked = false, schedule = emptySchedule(), query, config = {}, initialSettings } = {}) {
  const dir = path.join(root, name)
  await mkdir(dir, { recursive: true })
  let settingsFile = path.join(dir, 'settings.json')
  if (blocked) {
    // 文件充当父目录，跨平台稳定触发写失败，不依赖权限位或真实用户目录。
    const blocker = path.join(dir, 'not-a-directory')
    await writeFile(blocker, 'isolated blocker')
    settingsFile = path.join(blocker, 'settings.json')
  }
  const tools = new Map()
  const commands = new Map()
  if (initialSettings !== undefined && !blocked) {
    await writeFile(settingsFile, JSON.stringify(initialSettings), 'utf8')
  }
  const ctx = {
    tools: { register: (definition) => (tools.set(definition.name, definition), () => {}) },
    get: (name) => name === 'schedule' ? schedule : undefined,
    inject: (deps, callback) => {
      const needs = Array.isArray(deps) ? deps : []
      const scope = {}
      if (needs.includes('sessionQuery')) scope.sessionQuery = query
      if (needs.includes('commands')) {
        scope.commands = {
          register: (definition) => (commands.set(definition.name, definition), () => {}),
          list: () => [...commands.values()],
        }
      }
      callback(scope)
      return () => {}
    },
    logger: { warn: () => {} },
  }
  apply(ctx, {
    stateFile: path.join(dir, 'state.json'), settingsFile,
    snapshotDir: path.join(dir, 'snapshots'), archiveStateFile: path.join(dir, 'archive.json'),
    clock: () => new Date(2026, 11, 13, 12), sessionQuery: query,
    ...config,
  })
  return {
    tools,
    settings: (args) => tools.get('daily_summary_settings').execute(args, { agent: { id: 'isolated-session' } }),
    command: (rawInput) => commands.get('daily-summary-settings').handler({ agent: { id: 'isolated-session' }, rawInput }),
    sources: async () => (await tools.get('daily_summary').execute({ date: '2026-12-13' }, {})).sources,
  }
}

for (const [action, extra] of [
  ['set_tuning', { tuning: { maxSessions: 7 } }],
  ['reset_tuning', { key: ['maxSessions'] }],
]) {
  check(`${action} 写失败必须回报 ok:false`, async () => {
    const host = await fixture(action, { blocked: true })
    assert.equal((await host.settings({ action, ...extra })).ok, false)
  })
}

check('settings 命令 tuning 写失败回报 success JSON ok:false', async () => {
  const host = await fixture('command-tuning', { blocked: true })
  const result = await host.command('tuning maxSessions 7')
  assert.equal(result.kind, 'success')
  assert.equal(JSON.parse(result.text).ok, false)
})

for (const [name, input] of [
  ['reset', 'tuning maxSessions default'], ['time', 'time 08:30'], ['target', 'target isolated-target'],
  ['log', 'log custom.txt'], ['archived', 'archived off'],
]) {
  check(`settings 命令 ${name} 写失败回报 success JSON ok:false`, async () => {
    const host = await fixture(`command-${name}`, { blocked: true })
    const result = await host.command(input)
    assert.equal(result.kind, 'success')
    assert.equal(JSON.parse(result.text).ok, false)
  })
}

for (const method of ['catalog', 'create']) {
  check(`reconcile ${method} 失败必须 report.ok:false`, async () => {
    const schedule = emptySchedule({ async [method]() { throw new Error(`${method} denied`) } })
    const host = await fixture(`${method}-failure`, { schedule })
    const result = await host.settings({ action: 'set_target', targetSessionId: 'isolated-target' })
    assert.match(result.report.errors.join(' '), new RegExp(`${method} denied`))
    assert.equal(result.report.ok, false)
    assert.equal(result.ok, false)
  })
}

check('tuning schema 必须声明所有可调 properties', async () => {
  const host = await fixture('schema')
  const schema = host.tools.get('daily_summary_settings').parameters.properties.tuning
  assert.ok(schema.properties && Object.keys(schema.properties).length > 0,
    'additionalProperties:false 却没有 properties，所有合法调参都会被宿主拒绝')
  assert.deepEqual(Object.keys(schema.properties).sort(), [
    'autoDelayGraceHours', 'charBudget', 'cutoverHour', 'maxEventsPerKind', 'maxSessions', 'snippetChars',
  ].sort())
})

check('素材标题查询失败必须填 null，返回值必须无损 JSON', async () => {
  const host = await fixture('title-failure', { query: queryFor([validEvent()], true) })
  const sources = await host.sources()
  assert.equal(sources.sessionCount, 1)
  assert.equal(sources.sessions[0].title, null)
  assert.equal(sources.workspaces[0].sessions[0].title, null)
  assert.deepEqual(sources, JSON.parse(JSON.stringify(sources)))
})

for (const [name, badEvent] of [
  ['缺失', message('缺时间事件')],
  ['NaN', message('NaN时间事件', { time: Number.NaN })],
]) {
  check(`事件 time ${name} 不得计入素材`, async () => {
    const host = await fixture(`bad-time-${name}`, { query: queryFor([validEvent(), badEvent]) })
    const sources = await host.sources()
    assert.equal(sources.sessionCount, 1)
    assert.equal(sources.sessions[0].eventCount, 1)
    assert.deepEqual(sources.sessions[0].userMessages, ['合法事件'])
  })
}

check('charBudget 0 经 config 生效', async () => {
  const host = await fixture('config-zero', { config: { charBudget: 0 }, query: queryFor([validEvent()]) })
  const result = await host.settings({ action: 'get' })
  assert.equal(result.tuning.values.charBudget, 0)
  assert.equal((await host.sources()).sessions[0].coverage.allocatedChars, null)
})

check('charBudget 0 经 settings 工具写入并回读', async () => {
  const host = await fixture('tool-zero')
  const saved = await host.settings({ action: 'set_tuning', tuning: { charBudget: 0 } })
  assert.equal(saved.ok, true)
  assert.equal(saved.tuning.values.charBudget, 0)
  assert.deepEqual(saved.tuning.overridden, ['charBudget'])
})

check('charBudget 0 经 settings 命令写入并回读', async () => {
  const host = await fixture('command-zero')
  const result = await host.command('tuning charBudget 0')
  assert.equal(result.kind, 'success')
  const payload = JSON.parse(result.text)
  assert.equal(payload.ok, true)
  assert.equal(payload.tuning.values.charBudget, 0)
})

check('非法 settings charBudget 回退到 config 的 0', async () => {
  const host = await fixture('invalid-setting-zero', {
    config: { charBudget: 0 }, initialSettings: { tuning: { charBudget: 'not-a-number' } },
  })
  const result = await host.settings({ action: 'get' })
  assert.equal(result.tuning.values.charBudget, 0)
})

// 正常路径守卫：避免所有失败只是测试桩不支持真实入口。
check('隔离正常设置写入与合法事件读取仍成功', async () => {
  const host = await fixture('healthy', { query: queryFor([validEvent()]) })
  const result = await host.settings({ action: 'set_tuning', tuning: { maxSessions: 7 } })
  assert.equal(result.ok, true)
  assert.equal(result.tuning.values.maxSessions, 7)
  const sources = await host.sources()
  assert.equal(sources.sessions[0].eventCount, 1)
  assert.equal(sources.sessions[0].title, null)
})

let failed = 0
try {
  for (const { name, fn } of tests) {
    try {
      await fn()
      console.log(`PASS ${name}`)
    } catch (error) {
      failed += 1
      console.error(`FAIL ${name}: ${error?.message ?? error}`)
    }
  }
} finally {
  // root 是本入口刚创建、未从宿主配置派生的绝对路径。
  assert.equal(path.dirname(root), path.resolve(tmpdir()))
  await rm(root, { recursive: true, force: true })
}
console.log(`\n${tests.length - failed}/${tests.length} passed; ${failed} host-error checks failed`)
if (failed) process.exitCode = 1
