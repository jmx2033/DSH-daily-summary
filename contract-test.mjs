import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { apply, FIXED_TITLES, windowForDate } from './index.js'

const root = await mkdtemp(path.join(tmpdir(), 'ds-contract-'))
const tools = new Map()
let clock = new Date('2026-12-13T22:00:00+08:00')
apply({ tools: { register: tool => tools.set(tool.name, tool) }, get: () => undefined, inject() {} }, {
  stateFile: path.join(root, 'state.json'), settingsFile: path.join(root, 'settings.json'),
  snapshotDir: path.join(root, 'snapshots'), autoSchedule: false, clock: () => clock,
})
const exec = { agent: { id: 'contract-session' } }
const collected = await tools.get('daily_summary').execute({}, exec)
const draft = ({ first = '我让他去查破甲，结果他绕了一大圈。', indent = '    ', thoughts = ['接口的边界需要明确。', '回归测试要覆盖异常。'] } = {}) =>
  [collected.headline, '', FIXED_TITLES[0], indent + first, '', FIXED_TITLES[1], indent + '收获：想清楚了一个问题。', '', FIXED_TITLES[2], indent + '今天没有记录到这方面的事', '', FIXED_TITLES[3], ...thoughts.map(text => indent + text)].join('\n')
const check = (text, extra = {}) => tools.get('daily_summary_selfcheck').execute({ text, thinkingAvailable: true, ...extra }, exec)
const cases = [
  ['规则正例第一人称通过', async () => assert.equal((await check(draft())).ok, true)],
  ['第2段可以只有充实没有收获', async () => assert.equal((await check(draft().replace('    收获：想清楚了一个问题。', '    充实：做了一件事。'))).ok, true)],
  ['前3段每条在上界8条内', async () => {
    const many = Array.from({ length: 8 }, (_, i) => `    事件${i + 1}。`).join('\n')
    assert.equal((await check(draft().replace('    今天完成工作。', many))).ok, true)
  }],
  ['制表符不是四个半角空格', async () => assert.equal((await check(draft({ first: '今天完成工作。', indent: '\t\t\t\t' }))).ok, false)],
  ['四个思考点在上界内', async () => assert.equal((await check(draft({ first: '今天完成工作。', thoughts: ['甲。', '乙。', '丙。', '丁。'] }))).ok, true)],
  ['五个思考点在上界内', async () => assert.equal((await check(draft({ first: '今天完成工作。', thoughts: ['甲。', '乙。', '丙。', '丁。', '戊。'] }))).ok, true)],
  ['六个思考点超上界', async () => assert.equal((await check(draft({ first: '今天完成工作。', thoughts: ['甲。', '乙。', '丙。', '丁。', '戊。', '己。'] }))).ok, false)],
  ['负下界不能绕过校验', async () => assert.equal((await check(draft({ first: '今天完成工作。', thoughts: ['甲。'] }), { minThinkingSentences: -1 })).ok, false)],
  ['缺少正文不能通过', async () => assert.equal((await check(draft({ first: '今天完成工作。' }).replace('    收获：想清楚了一个问题。', ''))).ok, false)],
  ['段标题必须按序顶格', async () => assert.equal((await check(draft({ first: '今天完成工作。' }).replace(FIXED_TITLES[0], '    ' + FIXED_TITLES[0]))).ok, false)],
  ['全局来源许可不得放行其他行', async () => { const text = draft({ first: '今天完成工作。（来源：会话A）' }).replace('    收获：想清楚了一个问题。', '    收获：想清楚了一个问题。（来源：会话B）'); assert.equal((await check(text, { allowSources: true })).ok, false) }],
  ['明确核对的单条允许出处', async () => { const line = '今天完成工作。（来源：会话A）'; assert.equal((await check(draft({ first: line }), { sourceAllowedLine: line })).ok, true) }],
  ['其他段落的出处仍被拒绝', async () => { const line = '今天完成工作。（来源：会话A）'; const text = draft({ first: '今天完成工作。' }).replace('    收获：想清楚了一个问题。', '    收获：想清楚了一个问题。（来源：会话B）'); assert.equal((await check(text, { sourceAllowedLine: line })).ok, false) }],
  ['单行多出处仍被拒绝', async () => { const line = '今天完成工作。（来源：会话A）（来源：会话B）'; assert.equal((await check(draft({ first: line }), { sourceAllowedLine: line })).ok, false) }],
  ['默认仍拒绝出处', async () => assert.equal((await check(draft({ first: '今天完成工作。（来源：会话A）' }))).ok, false)],
  ['跨分钟使用原取数窗口', async () => { clock = new Date('2026-12-13T22:01:00+08:00'); assert.equal((await check(draft({ first: '今天完成工作。' }))).ok, true) }],
  ['原取数窗口可跨午夜自检', async () => { clock = new Date('2026-12-14T00:01:00+08:00'); assert.equal((await check(draft({ first: '今天完成工作。' }))).ok, true) }],
  ['显式今天不切回昨天', async () => assert.equal(windowForDate('2026-12-13', new Date('2026-12-13T02:00:00+08:00')).date, '2026-12-13')],
]
let failures = 0
for (const [name, test] of cases) {
  try { await test(); console.log('PASS ' + name) }
  catch (error) { failures++; console.error('FAIL ' + name + ': ' + error.message) }
}
assert.equal(failures, 0, `${failures} 个合同回归失败`)
console.log('contract-test: all assertions passed')
