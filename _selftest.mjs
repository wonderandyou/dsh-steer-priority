/**
 * 逻辑自测：不启动 DSH，用一个假的 ctx/agent 跑 apply()，
 * 验证「插话 → 摘出 → 打断 → 重新投递」的顺序与条件。
 */
import { apply } from './lib/index.js'

let pass = 0
let fail = 0

function check(name, condition, detail) {
  if (condition) {
    pass += 1
    console.log(`  ok   ${name}`)
  } else {
    fail += 1
    console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

function makeHarness(config) {
  const handlers = new Map()
  const calls = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    on(name, fn) {
      handlers.set(name, fn)
      return () => handlers.delete(name)
    },
    effect(fn) {
      const dispose = fn()
      return () => {
        if (typeof dispose === 'function') dispose()
      }
    },
    get() {
      return { roots: () => [] }
    },
    inject() {
      // 本测试不关心 systemPrompt 注入
    },
  }
  apply(ctx, config)
  const emit = (name, payload) => (handlers.get(name) ?? (() => {}))(payload)
  return { ctx, emit, calls }
}

function makeAgent({ status = 'running', nextStep = [], nextTurn = [], removeResult = true } = {}) {
  const calls = []
  const agent = {
    id: 'session-test',
    status,
    inbox: {
      nextStep,
      nextTurn,
      remove(id) {
        calls.push(['remove', id])
        return removeResult
      },
    },
    cancel(cause, options) {
      calls.push(['cancel', cause, options])
    },
    steer(message) {
      calls.push(['steer', message.id])
    },
  }
  return { agent, calls, nextStep }
}

const msg = (id, kind = 'user') => ({
  id,
  role: 'user',
  content: [{ type: 'text', text: `插话 ${id}` }],
  source: { kind },
})

console.log('1) 运行中 + 插话 → 摘出、打断、重新投递')
{
  const { emit } = makeHarness({ enabled: true, debugTools: false, guided: false })
  const m = msg('m1')
  const { agent, calls } = makeAgent({ nextStep: [m] })
  emit('agent/inbox/inserted', { agent, message: m })
  check('调用顺序 remove → cancel → steer',
    calls.length === 3 && calls[0][0] === 'remove' && calls[1][0] === 'cancel' && calls[2][0] === 'steer',
    JSON.stringify(calls.map(c => c[0])))
  check('取消原因是 hook', calls[1]?.[1]?.kind === 'hook', JSON.stringify(calls[1]?.[1]))
  check('保留其它排队消息 keepInbox=true', calls[1]?.[2]?.keepInbox === true)
  check('重新投递的是同一条消息', calls[2]?.[1] === 'm1')
}

console.log('2) 排队轮次里的消息（不是插话）→ 不动')
{
  const { emit } = makeHarness({ enabled: true, debugTools: false, guided: false })
  const m = msg('m2')
  const { agent, calls } = makeAgent({ nextStep: [], nextTurn: [m] })
  emit('agent/inbox/inserted', { agent, message: m })
  check('没有触发任何抢占', calls.length === 0, JSON.stringify(calls))
}

console.log('3) 非真人来源（工具/插件注入）→ 不动')
{
  const { emit } = makeHarness({ enabled: true, debugTools: false, guided: false })
  const m = msg('m3', 'tool')
  const { agent, calls } = makeAgent({ nextStep: [m] })
  emit('agent/inbox/inserted', { agent, message: m })
  check('没有触发任何抢占', calls.length === 0, JSON.stringify(calls))
}

console.log('4) 会话空闲时 → 不动（引擎本来就会直接开新轮）')
{
  const { emit } = makeHarness({ enabled: true, debugTools: false, guided: false })
  const m = msg('m4')
  const { agent, calls } = makeAgent({ status: 'idle', nextStep: [m] })
  emit('agent/inbox/inserted', { agent, message: m })
  check('没有触发任何抢占', calls.length === 0, JSON.stringify(calls))
}

console.log('5) 冷却期内 → 不动')
{
  const { emit } = makeHarness({ enabled: true, cooldownMs: 60000, debugTools: false, guided: false })
  const first = msg('m5a')
  const firstAgent = makeAgent({ nextStep: [first] })
  emit('agent/inbox/inserted', { agent: firstAgent.agent, message: first })
  const second = msg('m5b')
  const secondAgent = makeAgent({ nextStep: [second] })
  emit('agent/inbox/inserted', { agent: secondAgent.agent, message: second })
  check('第一次抢占生效', firstAgent.calls.length === 3)
  check('冷却中的第二次不抢占', secondAgent.calls.length === 0, JSON.stringify(secondAgent.calls))
}

console.log('6) 插话已被别处摘走（remove 返回 false）→ 不再打断')
{
  const { emit } = makeHarness({ enabled: true, debugTools: false, guided: false })
  const m = msg('m6')
  const { agent, calls } = makeAgent({ nextStep: [m], removeResult: false })
  emit('agent/inbox/inserted', { agent, message: m })
  check('只调用了 remove，没有 cancel/steer', calls.length === 1 && calls[0][0] === 'remove', JSON.stringify(calls))
}

console.log('7) 总开关关闭 → 完全不注册监听')
{
  const { emit } = makeHarness({ enabled: false })
  const m = msg('m7')
  const { agent, calls } = makeAgent({ nextStep: [m] })
  emit('agent/inbox/inserted', { agent, message: m })
  check('没有任何动作', calls.length === 0)
}

console.log('')
console.log(`结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)
