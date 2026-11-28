/**
 * client.js —— 把「工具被插话中断」那一行从故障红改成中性色。
 *
 * 为什么只能在前端：宿主在 `dsh-tools/src/pipeline.ts:364` 把「调用方取消」
 * 的结果强制标成 isError=true，`tools/post-execute` 只能改文字、改不了这个标志。
 * 红色来自 `--dsw-alias-state-error-primary`，所以在这里把工具行的错误色
 * 换成次要文字色。
 *
 * 代价（明确写出来）：真正的工具失败也不再涂红，只能靠文字和状态图标判断。
 * 不满意就把 lib/client.js 删掉、并去掉 package.json 里的 dsh.client。
 */

window.__ModuleLoader__.load({
  id: 'dsh-steer-priority',
  factory() {
    const STYLE_ID = 'dsh-steer-priority-neutral-tool-error'

    const CSS = `
      /* 工具行折叠摘要里的失败首行 */
      [class*="errorSummary"] {
        color: var(--dsw-alias-text-secondary, rgba(150, 150, 150, 1)) !important;
      }
      /* 工具行展开后的输出正文 */
      span[data-error] {
        color: var(--dsw-alias-text-secondary, rgba(150, 150, 150, 1)) !important;
      }
    `

    function ensureStyle() {
      if (typeof document === 'undefined') return
      if (document.getElementById(STYLE_ID) !== null) return
      const element = document.createElement('style')
      element.id = STYLE_ID
      element.textContent = CSS
      document.head.appendChild(element)
    }

    function removeStyle() {
      if (typeof document === 'undefined') return
      document.getElementById(STYLE_ID)?.remove()
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ensureStyle()
        ctx.effect(() => () => removeStyle(), 'steer-priority.neutral-tool-error')
      },
    }
  },
})
