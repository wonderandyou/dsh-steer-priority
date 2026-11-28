/**
 * dsh-steer-priority — 插话优先
 *
 * 默认行为：主人在任务跑到一半时「插话」（steer，进 next-step 队列），
 * 这条消息原本要等**当前这一节命令/工具跑完**才轮到模型看见。
 *
 * 本插件把它抬成最高优先级：
 *   1. 监听到插话刚进 next-step（还不是排队轮次）；
 *   2. 立刻 abort 当前 step（正在跑的工具、正在流的模型输出都会被打断）；
 *   3. 把这条插话重新投递成「唤醒输入」——引擎会把它排进下一轮，并在
 *      被中断的那一轮收敛后立即开新 turn，模型第一步就看到插话内容。
 *
 * 只动 DSH 自己的 Agent/Inbox API（cancel / inbox.remove / steer），
 * 不 spawn 外部程序、不起服务、不写别处的文件。
 */

export const name = 'steer-priority'

import fs from 'node:fs'
import { PROTOCOL, INTERRUPTED_RESULT, BACKGROUND_HINT } from './guide.js'

/** 诊断日志落盘位置（只在 diag: true 时写）。 */
const DIAG_FILE = 'D:\\插件\\dsh-steer-priority\\_diag.log'

/** 插件级别的一次性提示，避免日志刷屏。 */
const DEFAULT_CONFIG = {
  /** 总开关；false = 本插件完全不动任何东西。 */
  enabled: true,
  /** 两次抢占之间的最小间隔（毫秒），防止连发插话时来回打断。0 = 不限制。 */
  cooldownMs: 0,
  /** 只处理没有父 agent 的会话（主会话），跳过 subagent 的内部插话。 */
  onlyRoots: false,
  /** 注册自测工具 steer_probe（验证插话抢占用，默认关）。 */
  debugTools: false,
  /** 把日志同时写进 _diag.log，用于联调（默认关）。 */
  diag: false,
  /** 打断后注入「插话中断协议」，告诉模型怎么用最小代价接上。 */
  guided: true,
  /** 协议在打断后保持多久（毫秒）。够覆盖接上的那几步即可。 */
  guideWindowMs: 120000,
  /** 把被打断工具的结果文案换成中性说明（改不了 isError，改得了内容）。 */
  softInterrupt: true,
  /** 常驻提示「长任务后台化」，让插话打断不到生产任务。 */
  backgroundHint: true,
}

/** 打断原因：用 hook 而不是 user，避免被当成「用户点了停止」。 */
const CANCEL_CAUSE = { kind: 'hook', reason: 'steer-priority' }

export function apply(ctx, rawConfig) {
  const cfg = { ...DEFAULT_CONFIG, ...(rawConfig ?? {}) }
  if (cfg.enabled !== true) return

  const handled = new Set()
  let lastStealAt = 0
  let guideUntil = 0
  let announced = false

  const log = (level, message) => {
    const text = `[steer-priority] ${message}`
    if (cfg.diag === true) {
      try {
        fs.appendFileSync(DIAG_FILE, `${new Date().toISOString()} ${level} ${message}\n`, 'utf8')
      } catch {
        // 诊断文件写不了就算了
      }
    }
    try {
      const logger = ctx.logger
      if (logger !== undefined) {
        const fn = logger[level] ?? logger.info ?? logger
        if (typeof fn === 'function') {
          fn.call(logger, text)
          return
        }
      }
    } catch {
      // 日志不可用时退回控制台
    }
    if (level === 'warn' || level === 'error') console.warn(text)
    else console.log(text)
  }

  /** 主会话判定：没有父 agent。 */
  const isRootAgent = (agent) => {
    try {
      const agents = ctx.get?.('agents')
      if (agents === undefined || typeof agents.roots !== 'function') return true
      return agents.roots().includes(agent)
    } catch {
      return true
    }
  }

  /** 这条消息此刻是不是「插话」（在 next-step 里，而不是排队轮次）。 */
  const isSteering = (agent, message) => {
    const next = agent?.inbox?.nextStep
    if (!Array.isArray(next)) return false
    return next.some((candidate) => candidate?.id === message.id)
  }

  /** 抢占：摘出插话 → 打断当前 step → 以唤醒输入重新投递。 */
  const seize = (agent, message) => {
    const inbox = agent.inbox
    let removed = false
    try {
      removed = inbox.remove(message.id) === true
    } catch (error) {
      log('warn', `摘出插话失败（${message.id}）：${String(error?.message ?? error)}`)
      return false
    }
    if (!removed) return false

    // 先中断：正在跑的工具/模型流会收到 abort signal。
    // keepInbox 保留其它排队消息，不误伤主人后发的插话。
    agent.cancel(CANCEL_CAUSE, { keepInbox: true })
    // 中断之后再投递：引擎会把「abort 后的唤醒输入」排进下一轮，
    // 并在被中断的一轮收敛后立刻开新 turn（见 agent-loop 的 send 契约）。
    agent.steer(message)
    lastStealAt = Date.now()
    if (cfg.guided !== false) {
      const windowMs = Number.isFinite(Number(cfg.guideWindowMs)) ? Number(cfg.guideWindowMs) : 120000
      guideUntil = lastStealAt + Math.max(0, windowMs)
    }
    return true
  }

  const onInserted = (payload) => {
    try {
      const agent = payload?.agent
      const message = payload?.message
      if (agent === undefined || message === undefined) return
      // 只处理真人输入：工具回填的上下文、插件注入都不是插话。
      if (message?.source?.kind !== 'user') return
      if (agent.status !== 'running') return
      if (cfg.onlyRoots === true && !isRootAgent(agent)) return
      if (!isSteering(agent, message)) return
      if (handled.has(message.id)) return

      if (cfg.cooldownMs > 0 && Date.now() - lastStealAt < cfg.cooldownMs) {
        // 冷却期内不抢：让它在下一个 step 边界正常生效（与原行为一致）。
        log('info', `冷却中，插话 ${message.id} 走常规 step 边界`)
        return
      }

      handled.add(message.id)
      const ok = seize(agent, message)
      if (ok) {
        log('info', `插话抢占：已中断当前步骤，立即执行（会话 ${agent.id}，消息 ${message.id}）`)
        if (!announced) {
          announced = true
          log('info', '插话优先已生效：插话将立刻打断当前步骤，而不是等命令跑完')
        }
      } else {
        handled.delete(message.id)
      }
    } catch (error) {
      log('warn', `处理插话时出错：${String(error?.message ?? error)}`)
    }
  }

  ctx.effect(() => {
    const dispose = ctx.on('agent/inbox/inserted', onInserted)
    return () => {
      if (typeof dispose === 'function') dispose()
    }
  }, 'steer-priority.listen()')

  log('info', `已激活：debugTools=${cfg.debugTools === true} guided=${cfg.guided !== false} diag=${cfg.diag === true}；监听 agent/inbox/inserted 已注册`)

  if (cfg.debugTools === true) installProbe(ctx, log)
  installGuide(ctx, cfg, log, () => guideUntil > Date.now())
  if (cfg.softInterrupt !== false) installInterruptResult(ctx, log)
  if (cfg.backgroundHint !== false) installBackgroundHint(ctx, log)
}

/**
 * 把「被插话打断」的工具结果文案换成中性说明。
 *
 * 只能覆盖 content：引擎在 caller 取消时会把 isError 强制设成 true，
 * 所以客户端是否涂红改不动，能改的是模型看到的内容。
 */
function installInterruptResult(ctx, log) {
  try {
    const dispose = ctx.on('tools/post-execute', async (exec, result, next) => {
      const decision = await next()
      try {
        const info = result?.info
        const aborted = info?.code === 'ABORTED'
          || result?.message === 'tool call aborted'
          || (Array.isArray(result?.content)
            && result.content.some(block => typeof block?.text === 'string' && block.text.includes('tool call aborted')))
        if (!aborted) return decision
        return { kind: 'accept', content: [{ type: 'text', text: INTERRUPTED_RESULT }] }
      } catch {
        return decision
      }
    })
    if (typeof dispose === 'function') {
      ctx.effect(() => dispose, 'steer-priority.interrupt-result')
    }
    log('info', '被打断的工具结果已改为中性文案')
  } catch (error) {
    log('warn', `工具结果改写注册失败：${String(error?.message ?? error)}`)
  }
}

/** 常驻提示：长任务先进后台，插话就打断不到生产任务。 */
function installBackgroundHint(ctx, log) {
  try {
    if (typeof ctx.inject !== 'function') return
    ctx.inject(['systemPrompt'], (promptCtx) => {
      try {
        const prompt = promptCtx?.systemPrompt
        if (prompt === undefined || typeof prompt.section !== 'function') return
        ctx.effect(
          () => prompt.section({
            name: 'steer-priority/background',
            order: 880,
            interpolate: false,
            text: () => BACKGROUND_HINT,
          }),
          'steer-priority.background-section',
        )
        log('info', '长任务后台化提示已注册')
      } catch (error) {
        log('warn', `长任务后台化提示注册失败：${String(error?.message ?? error)}`)
      }
    })
  } catch (error) {
    log('warn', `请求 systemPrompt 依赖失败：${String(error?.message ?? error)}`)
  }
}

/**
 * 打断后的恢复协议：只在刚抢占过的一小段时间里注入，
 * 平时返回空串，不占系统提示预算。
 */
function installGuide(ctx, cfg, log, active) {
  if (cfg.guided === false) return
  try {
    if (typeof ctx.inject !== 'function') return
    ctx.inject(['systemPrompt'], (promptCtx) => {
      try {
        const prompt = promptCtx?.systemPrompt
        if (prompt === undefined || typeof prompt.section !== 'function') return
        ctx.effect(
          () => prompt.section({
            name: 'steer-priority/recover',
            order: 900,
            interpolate: false,
            text: () => (active() ? PROTOCOL : ''),
          }),
          'steer-priority.recover-section',
        )
        log('info', '插话恢复协议已注册（仅在打断后注入）')
      } catch (error) {
        log('warn', `插话恢复协议注册失败：${String(error?.message ?? error)}`)
      }
    })
  } catch (error) {
    log('warn', `请求 systemPrompt 依赖失败：${String(error?.message ?? error)}`)
  }
}

/** 自测工具：安排一次延时插话，用来验证「工具运行中被插话打断」。 */
function installProbe(ctx, log) {
  try {
    ctx.inject(['tools'], (toolCtx) => {
      try {
        const tools = toolCtx?.tools
        if (tools === undefined || typeof tools.register !== 'function') return
        const definition = {
          name: 'steer_probe',
          description: '自测用：延时向当前会话投递一条「插话」（steer），用来验证插话优先插件是否真的打断当前步骤。delayMs 后触发。',
          parameters: {
            type: 'object',
            additionalProperties: false,
            properties: {
              delayMs: { type: 'integer', description: '延时毫秒数，默认 3000' },
              text: { type: 'string', description: '插话内容' },
            },
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: { ok: { type: 'boolean' }, text: { type: 'string' } },
              required: ['ok', 'text'],
            },
            render: (args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
          },
          execute: async (args, exec) => {
            const delayMs = Number.isFinite(Number(args?.delayMs)) ? Math.max(0, Number(args.delayMs)) : 3000
            const text = String(args?.text ?? '（自测插话）请立刻停下并只回复：收到插话')
            const agent = exec?.agent ?? ctx.get?.('agents')?.currentInitiator?.()
            if (agent === undefined) return { ok: false, text: '拿不到当前会话的 agent（不在驱动链里）' }
            const message = {
              id: `steer-probe-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              role: 'user',
              content: [{ type: 'text', text }],
              source: { kind: 'user' },
            }
            setTimeout(() => {
              try {
                agent.steer(message)
                log('info', `自测插话已投递（${message.id}），会话 ${agent.id} 状态 ${agent.status}`)
              } catch (error) {
                log('warn', `自测插话投递失败：${String(error?.message ?? error)}`)
              }
            }, delayMs)
            return { ok: true, text: `已安排 ${delayMs}ms 后插话，消息 ${message.id}。请在同一回复里紧接着跑一个耗时长的工具来验证打断。` }
          },
        }
        ctx.effect(() => tools.register(definition), 'steer-priority.tool.steer_probe')
      } catch (error) {
        log('warn', `自测工具注册失败：${String(error?.message ?? error)}`)
      }
    })
  } catch (error) {
    log('warn', `请求 tools 依赖失败：${String(error?.message ?? error)}`)
  }
}
