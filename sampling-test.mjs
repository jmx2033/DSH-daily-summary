import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  pickWithinQuota,
  pickToolCalls,
  buildSessionPayload,
  toLosslessJson,
  pickThinkingHints,
  shareText,
  writeSnapshot,
  isFullyEmptyDraft,
  windowForDate,
  RUNTIME_RULES,
  FIXED_TITLES,
  SNAPSHOT_RETENTION_DAYS,
  FOURTH_SECTION_RULE,
  FOURTH_SECTION_MIN_LINES,
  FOURTH_SECTION_MAX_LINES,
  KIND_SHARE,
  CLIP_BY_KIND,
  DEFAULT_CHAR_BUDGET,
} from './index.js'

const long = (n) => 'x'.repeat(n)

// 1) 额度决定条数：40000 字符额度、单条 800 → 50 条；素材不够就全给
const users = Array.from({ length: 200 }, (_, i) => `u${i}-${long(50)}`)
const picked = pickWithinQuota(users, 40_000, CLIP_BY_KIND.user)
assert.equal(picked.length, 50, `应挑出 50 条，实际 ${picked.length}`)
assert.ok(picked.every((t) => t.length <= CLIP_BY_KIND.user), '每条不超过分级截断长度')
assert.equal(pickWithinQuota(users.slice(0, 3), 40_000, 800).length, 3, '素材不足时全给')

// 2) 额度为 0 时至少留 1 条（有素材就不能空）
assert.equal(pickWithinQuota(users, 0, 800).length, 1)

// 3) 条数硬上限 200
const huge = Array.from({ length: 1000 }, () => long(10))
assert.equal(pickWithinQuota(huge, 10_000_000, 10).length, 200, '不应超过硬上限')

// 4) 写操作优先：混合 read/write 时，变更类应占多数
const calls = []
for (let i = 0; i < 50; i += 1) calls.push(`read_file src/f${i}.js`)
for (let i = 0; i < 10; i += 1) calls.push(`write_file src/out${i}.js`)
const chosen = pickToolCalls(calls, 10 * CLIP_BY_KIND.toolCalls, CLIP_BY_KIND.toolCalls)
const writes = chosen.filter((t) => t.includes('write_file')).length
assert.ok(chosen.length > 0, '应挑出工具调用')
assert.ok(writes >= Math.ceil(chosen.length * 0.4), `变更类应占多数，实际 ${writes}/${chosen.length}`)
assert.ok(chosen.every((t) => t.length <= CLIP_BY_KIND.toolCalls))

// 优先不是上限：另一类不足时，应从尚未选择的优选池补满。
const allWrites = Array.from({ length: 20 }, (_, i) => `write_file item-${i}`)
assert.equal(pickToolCalls(allWrites, 10 * CLIP_BY_KIND.toolCalls, CLIP_BY_KIND.toolCalls).length, 10)
const allTechnical = Array.from({ length: 5 }, (_, i) => `技术方案${i}的根因与接口测试的判断依据。` + '这个结论需要认真记录以便今后回看。'.repeat(4))
assert.equal(pickThinkingHints([{ reasoning: allTechnical }], 5).length, 5)

// 5) buildSessionPayload：预算模式 vs 旧模式字段一致
const item = {
  sessionId: 's1',
  isCurrent: false,
  cwd: 'D:/w',
  live: true,
  firstAt: '2026-11-16T00:00:00.000Z',
  lastAt: '2026-11-16T10:00:00.000Z',
  rawChars: 100_000,
  buckets: {
    user: Array.from({ length: 100 }, () => long(500)),
    assistant: Array.from({ length: 100 }, () => long(500)),
    toolCalls: Array.from({ length: 100 }, () => `write_file a${long(20)}`),
    toolErrors: [long(300)],
    reasoning: Array.from({ length: 50 }, () => long(200)),
  },
}
const budgetedPayload = buildSessionPayload(item, {
  quota: 50_000,
  maxEventsPerKind: 24,
  snippetChars: 160,
})
assert.ok(budgetedPayload.userMessages.length > 0)
assert.equal(budgetedPayload.coverage.allocatedChars, 50_000)
assert.equal(budgetedPayload.coverage.rawUserMessages, 100)
assert.ok(budgetedPayload.coverage.sampled, '应有抽样标记')
assert.equal(budgetedPayload.coverage.rawToolErrors, 1, '新增的原始错误数应保留')

// 用户消息条数应明显多于旧模式下的一刀切（每条 800 字 > 160 字，但条数由额度定）
assert.ok(
  budgetedPayload.userMessages[0].length > 160,
  '分级截断后用户消息应长于旧的 160 字',
)

// 6) quota=0 → 旧行为：每类 ≤ maxEventsPerKind 条、每条 ≤ snippetChars
const legacy = buildSessionPayload(item, { quota: 0, maxEventsPerKind: 24, snippetChars: 160 })
assert.equal(legacy.coverage.allocatedChars, null)
assert.ok(legacy.userMessages.length <= 24)
assert.ok(legacy.userMessages.every((t) => t.length <= 160))

// 7) 默认预算就是导出的常量
assert.equal(DEFAULT_CHAR_BUDGET, 400_000)

// 8) 工具返回体必须能无损 JSON 化：undefined / 非有限数 都要被清掉
//    （reminders / candidates 来自外部服务，字段里可能带 undefined；
//     命令路径被 JSON.stringify 掩盖，工具路径会直接报 "not lossless JSON"）
const dirty = {
  a: undefined,
  b: NaN,
  c: Infinity,
  d: [1, undefined, { e: undefined, f: 'ok' }],
  g: { h: undefined, i: 3 },
  j: 'text',
}
const clean = toLosslessJson(dirty)
assert.deepEqual(Object.keys(clean).sort(), ['b', 'c', 'd', 'g', 'j'])
assert.equal(clean.b, null, 'NaN 应变成 null')
assert.equal(clean.c, null, 'Infinity 应变成 null')
assert.deepEqual(clean.d, [1, null, { f: 'ok' }])
assert.deepEqual(clean.g, { i: 3 })
assert.equal(clean.j, 'text')
assert.doesNotThrow(() => JSON.stringify(clean))

// 9) 五类配额总和为 1，思考类不低于 15%（第 4 段要写 2-5 个点）
const shareSum = Object.values(KIND_SHARE).reduce((sum, value) => sum + value, 0)
assert.ok(Math.abs(shareSum - 1) < 1e-9, `配额总和应为 1，实际 ${shareSum}`)
assert.ok(KIND_SHARE.reasoning >= 0.15, '思考类配额应提到 15%')

// 10) 思考候选：过滤过短、去重、最多 5 条、按因果密度+长度排序
const filler = (piece) => piece.repeat(20)
const hints = pickThinkingHints(
  [
    { reasoning: ['先看看', filler('这里有个很长的过程性思考。')] },
    {
      reasoning: [
        `其实问题在于配置写错了，${filler('所以')}`,
        `其实问题在于配置写错了，${filler('所以')}`,
        filler('另一条很长的记录'),
      ],
    },
  ],
  5,
)
assert.ok(hints.length > 0, '应有候选')
assert.ok(hints.length <= 5, '最多 5 条')
assert.equal(new Set(hints).size, hints.length, '不应有重复')
assert.ok(hints.every((text) => text.length <= 220), '每条不超过 220 字')
assert.equal(pickThinkingHints([{ reasoning: ['短'] }]).length, 0, '过短的思考不算候选')
assert.ok(
  hints[0].includes('其实问题在于'),
  '讲因果/结论的思考应排在流水账式思考前面',
)

// 11) 文案里的配额百分比必须与 KIND_SHARE 一致（防止再次「文案说 8%、代码给 15%」）
const shareLine = shareText()
for (const [key, ratio] of Object.entries(KIND_SHARE)) {
  const pct = Math.round(ratio * 100)
  assert.ok(
    shareLine.includes(`${pct}%`),
    `文案应包含 ${key} 的 ${pct}%，实际：${shareLine}`,
  )
}
assert.equal(shareLine, '用户指令 36%、助手回复 22%、工具调用 14%、工具错误 13%、推理 15%')

// 12) 第 4 段规则的单一真相：常量与 SKILL.md 必须一致
//     （不做文档生成 —— 用断言守住漂移，比引入生成管线简单得多）
assert.ok(FOURTH_SECTION_RULE.includes('单独成段'), '常量应包含「每个点单独一行」的要求')
assert.ok(FOURTH_SECTION_RULE.includes('可以写长'), '常量应允许每个点写长')
assert.ok(FOURTH_SECTION_RULE.includes('不用 - 起行'), '常量应包含禁用 - 的约束')
assert.ok(
  FOURTH_SECTION_RULE.includes(`${FOURTH_SECTION_MIN_LINES} 到 ${FOURTH_SECTION_MAX_LINES} 个点`),
  '常量的点数区间应与上下界常量一致',
)
assert.ok(FOURTH_SECTION_MIN_LINES < FOURTH_SECTION_MAX_LINES, '下界应小于上界')

{
  const skill = await readFile(new URL('./docs/SKILL.md', import.meta.url), 'utf8')
  // SKILL.md 里那条规则是人工写的 markdown，抽取关键片段比对
  const skillLine = skill
    .split('\n')
    .find((line) => line.includes('第 4 段不用 - 起行'))
  assert.ok(skillLine, 'SKILL.md 应有一条第 4 段规则')
  assert.ok(skillLine.includes('单独成段'), 'SKILL.md 必须同代码一样要求分行')
  assert.ok(skillLine.includes('可以写长'), 'SKILL.md 必须同代码一样允许写长')
  assert.ok(
    skillLine.includes(`${FOURTH_SECTION_MIN_LINES} 到 ${FOURTH_SECTION_MAX_LINES} 个点`),
    `SKILL.md 的点数区间必须与代码一致（${FOURTH_SECTION_MIN_LINES} 到 ${FOURTH_SECTION_MAX_LINES}）：${skillLine}`,
  )
}

// 13) 素材快照：写入当天文件，并按 3 天留存清理更早的
{
  const dir = await mkdtemp(path.join(tmpdir(), 'ds-snapshot-'))
  const mk = (date) => path.join(dir, `${date}.json`)
  // 预置：3 天前的应该留（边界内）、4 天前的应该删
  await writeFile(mk('2026-11-14'), '{"old":true}', 'utf8') // 超出留存
  await writeFile(mk('2026-11-15'), '{"edge":true}', 'utf8') // 恰好在上界内

  const result = await writeSnapshot(dir, '2026-11-18', { sessions: [{ sessionId: 'a' }] })
  assert.equal(result.written, true)
  assert.ok(result.path && result.path.endsWith('2026-11-18.json'))

  const saved = JSON.parse(await readFile(mk('2026-11-18'), 'utf8'))
  assert.equal(saved.date, '2026-11-18')
  assert.ok(saved.savedAt, '应记录落盘时间')
  assert.deepEqual(saved.sources.sessions, [{ sessionId: 'a' }], '素材应完整保存')

  const names = (await readdir(dir)).filter((n) => n.endsWith('.json')).sort()
  assert.ok(names.includes('2026-11-18.json'), '当天快照必须存在')
  assert.ok(names.includes('2026-11-15.json'), '3 天内的要留')
  assert.ok(!names.includes('2026-11-14.json'), '超过 3 天的要清掉')
  assert.equal(result.pruned, 1, '应清理 1 个过期快照')

  assert.ok(SNAPSHOT_RETENTION_DAYS === 3, '留存天数应为 3')
}

// 2026-12-13：取数失败的结果不得覆盖同日已有的有效快照
{
  const dir = await mkdtemp(path.join(tmpdir(), 'daily-summary-snap-keep-'))
  const mk = (d) => path.join(dir, `${d}.json`)

  // 先写一份有效素材
  const good = await writeSnapshot(dir, '2026-12-13', {
    sessions: [{ sessionId: 'real', userMessages: ['真实素材'] }],
    sessionCount: 1,
  })
  assert.equal(good.written, true)
  const goodSize = (await stat(mk('2026-12-13'))).size

  // 再写一次取数失败的结果
  const failed = await writeSnapshot(dir, '2026-12-13', {
    error: '会话列表读不出：boom',
    sessions: [],
    sessionCount: 0,
  })
  assert.equal(failed.written, false, '失败结果不该覆盖有效快照')
  assert.equal(failed.skipped, 'existing-valid', '应标记为跳过')

  const after = JSON.parse(await readFile(mk('2026-12-13'), 'utf8'))
  assert.equal(after.sources.sessionCount, 1, '原素材必须还在')
  assert.deepEqual(after.sources.sessions[0].userMessages, ['真实素材'])
  assert.ok(!after.sources.error, '不该写入错误信息')
  assert.equal((await stat(mk('2026-12-13'))).size, goodSize, '文件大小不变')

  // 但如果此前没有有效快照，失败结果照常写入（便于事后排查）
  const dir2 = await mkdtemp(path.join(tmpdir(), 'daily-summary-snap-fail-'))
  const firstFail = await writeSnapshot(dir2, '2026-12-13', {
    error: 'boom',
    sessions: [],
    sessionCount: 0,
  })
  assert.equal(firstFail.written, true, '没有旧快照时，失败结果应照常写入')
  const savedFail = JSON.parse(await readFile(path.join(dir2, '2026-12-13.json'), 'utf8'))
  assert.equal(savedFail.sources.error, 'boom')
}

// 14) 运行时规则是单一来源：包含四段结构、口吻定义、用户风格
{
  const joined = RUNTIME_RULES.join('\n')
  assert.ok(Array.isArray(RUNTIME_RULES), 'RUNTIME_RULES 应为数组')
  assert.ok(RUNTIME_RULES.length >= 7, '应包含全部运行时规则')
  assert.ok(joined.includes(FOURTH_SECTION_RULE), '第 4 段规则必须来自常量而非另写一份')
  assert.ok(joined.includes('sources.speakers'), '口吻规则必须指引模型查 speakers 标签表')
  assert.ok(joined.includes('userMessages'), '口吻规则必须说明 userMessages 是「我」说的')
  assert.ok(joined.includes('正例') && joined.includes('反例'), '口吻规则必须给正反例对照')
  assert.ok(joined.includes('你一质疑我重测'), '反例要覆盖主客颠倒这种写法')
  // 不能把「你」一刀切禁掉：用户手写日志里「你」很常见（实测 79 行）
  assert.ok(
    joined.includes('「你」本身没被禁'),
    '规则必须说明「你」没有被禁用，否则会误伤用户的正常语感',
  )
  assert.ok(joined.includes('语气按用户本人的习惯写'), '应包含用户风格条目')
  assert.ok(joined.includes('我靠'), '风格规则应允许用户常用的粗口')
  assert.ok(joined.includes('口语化'), '风格规则应要求口语化')
  // 四段标题必须与 FIXED_TITLES 对得上（规则里没写标题，但结构文案要一致）
  assert.ok(FIXED_TITLES.length === 4)
}

// 15) SKILL.md 已降级为设计说明：不再带 version，且明确不参与运行时
{
  const skill = await readFile(new URL('./docs/SKILL.md', import.meta.url), 'utf8')
  assert.ok(
    !/^version:/m.test(skill),
    'SKILL.md 不应再有 version 字段（它不参与运行时，同步版本号是纯负担）',
  )
  assert.ok(
    skill.includes('不参与运行时'),
    'SKILL.md 应明确标注自己是设计说明',
  )
  assert.ok(
    skill.includes('RUNTIME_RULES'),
    'SKILL.md 应指出真正的规则来源',
  )
}

// 16) 技术类思考必须优先进入候选（否则第 4 段会被生活感悟占满）
{
  const filler = (s) => s.repeat(6) + '。'
  const entries = [
    {
      reasoning: [
        filler('今天心里挺舒服的，感觉一切都在慢慢变好，其实也没那么难'),
        filler('生活就是这样，关键是要放平心态，所以我不着急'),
      ],
    },
    {
      reasoning: [
        filler('根因是插件的 SKILL.md 从来没被加载过，日志里也没有索引'),
        filler('排查发现是路径配置写错，脚本里的正则没匹配到注册表字段'),
      ],
    },
  ]
  const hints = pickThinkingHints(entries, 5)
  const techish = hints.filter((t) => /根因|插件|日志|索引|配置|脚本|正则|注册表|字段/.test(t))
  assert.ok(techish.length >= 2, `技术类候选应占多数，实际 ${techish.length}/${hints.length}`)
}

// 17) 全空成稿判定：四段都只有「今天没有记录到…」才算全空
{
  const emptyDraft = [
    '每日总结 · 2026-11-30（周一，本地时区，统计区间 00:00–24:00（进行中，截至 23:41））',
    '',
    '1.我觉得开心的事',
    '- 今天没有记录到这方面的事',
    '',
    '2.我觉得充实的事（+ 我觉得有收获的事）',
    '- 今天没有记录到这方面的事',
    '',
    '3.可能需要改进的事',
    '- 今天没有记录到这方面的事',
    '',
    '4.今日份思考',
    '今天没有记录到可以回看的思考。',
  ].join('\n')
  assert.equal(isFullyEmptyDraft(emptyDraft), true, '四段全空应判为全空成稿')

  const hasOneItem = emptyDraft.replace(
    '- 今天没有记录到这方面的事',
    '- 修好了取数降级，一个会话冲突不再拖垮整天',
  )
  assert.equal(isFullyEmptyDraft(hasOneItem), false, '只要有一个实质条目就不是全空')

  assert.equal(isFullyEmptyDraft(''), true, '空字符串算全空')

  // 2026-12-13 修：带「说明：」降级声明的全空稿也必须判为全空。
  // 否则说明行被当成实质内容，空稿被标成已交付，当天再也不能重跑。
  const emptyWithNotice = `${emptyDraft}\n说明：未获取到可总结素材。`
  assert.equal(
    isFullyEmptyDraft(emptyWithNotice),
    true,
    '带「说明：」声明的全空稿仍应判为全空',
  )
  const emptyWithThinNotice = `${emptyDraft}\n说明：今日可回溯内容有限，实际覆盖 2 个会话。`
  assert.equal(isFullyEmptyDraft(emptyWithThinNotice), true, '带覆盖声明的全空稿也算全空')

  // 但真有一句实质内容时，带说明行仍应判为非空
  const realWithNotice = emptyDraft.replace(
    '- 今天没有记录到这方面的事',
    '- 修好了取数降级',
  )
  assert.equal(
    isFullyEmptyDraft(`${realWithNotice}\n说明：未获取到可总结素材。`),
    false,
    '有实质内容时说明行不该让它变成全空',
  )
}

// 18) 显式日期补记：windowForDate 的合法性与边界
{
  const now = new Date(2026, 11, 1, 10, 16) // 2026-12-01 10:16
  // 过去的日期 → 凌晨补记形态
  const past = windowForDate('2026-11-30', now, 4)
  assert.ok(past, '已过去的日期应能解析')
  assert.equal(past.date, '2026-11-30')
  assert.equal(past.branch, 'catch-up')
  assert.equal(past.note, '（凌晨补记）')
  assert.equal(past.interval, '00:00–24:00')

  // 今天 → 走 resolveWindow（进行中，带截至时刻）
  const today = windowForDate('2026-12-01', now, 4)
  assert.ok(today, '今天应能解析')
  assert.equal(today.date, '2026-12-01')
  assert.equal(today.branch, 'in-progress')
  assert.ok(String(today.note).includes('截至'), '今天应带截至时刻')

  // 未来 → 拒绝
  assert.equal(windowForDate('2026-12-02', now, 4), undefined, '未来日期应被拒绝')
  // 非法格式 / 假日期 → 拒绝
  assert.equal(windowForDate('2026/11/30', now, 4), undefined, '斜杠格式不接受')
  assert.equal(windowForDate('2026-02-31', now, 4), undefined, '不存在的日期应被拒绝')
  assert.equal(windowForDate('', now, 4), undefined, '空字符串应被拒绝')
  assert.equal(windowForDate('abc', now, 4), undefined, '垃圾输入应被拒绝')
}

console.log('sampling-test: all assertions passed')
