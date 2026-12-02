import DOMPurify from 'dompurify'
import katex from 'katex'
import { Marked } from 'marked'

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

// 修复模型常见的强调符号空格、全角符号和未闭合加粗，降低原始符号直接露出的概率。
export function repairEmphasis(text: string): string {
  const repaired = text
    .replace(/\r\n?/g, '\n')
    .replaceAll('＊＊', '**')
    .replaceAll('＿＿', '__')
    .replaceAll('～～', '~~')
    .replace(/(\*\*|__|~~)([ \t]+)([^\n]*?\S)([ \t]+)\1/g, '$2$1$3$1$4')

  let inFence = false
  return repaired
    .split('\n')
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence
        return line
      }
      if (inFence) return line

      const markers = line.match(/(?<!\\)\*\*/g)?.length || 0
      if (markers % 2 === 1 && /\*\*[^\s*]/u.test(line)) {
        return `${line}**`
      }
      return line
    })
    .join('\n')
}

// 给 Markdown 表格增加统一的滚动容器和样式类，避免宽表格撑破 AI 回答卡片。
export function decorateTables(html: string): string {
  return html.replace(
    /<table(?:\s[^>]*)?>([\s\S]*?)<\/table>/g,
    '<div class="md-table-wrap" role="region" aria-label="数据表格" tabindex="0">' +
      `<table class="md-table">$1</table>` +
    '</div>'
  )
}

// 当 KaTeX 也无法渲染时，把公式降级成普通人能读懂的文字，避免出现原始代码。
function toReadableMath(expression: string): string {
  let out = expression
  out = out.replace(/\\text\{([^}]*)\}/g, '$1')
  out = out.replace(/\\times/g, '×')
  out = out.replace(/\\cdot/g, '·')
  out = out.replace(/\\div/g, '÷')
  out = out.replace(/\\pm/g, '±')
  out = out.replace(/\\leq/g, '≤')
  out = out.replace(/\\geq/g, '≥')
  out = out.replace(/\\ne/g, '≠')
  out = out.replace(/\\approx/g, '≈')
  out = out.replace(/\\frac\{([^{}]*)\}\{([^{}]*)\}/g, '($1)÷($2)')
  out = out.replace(/\\sqrt\{([^{}]*)\}/g, '√($1)')
  out = out.replace(/\\left|\\right|\\big|\\Big|\\bigg|\\Bigg/g, '')
  out = out.replace(/\\%|%/g, '%')
  out = out.replace(/\\_/g, '_')
  out = out.replace(/\\&/g, '&')
  out = out.replace(/\\#/g, '#')
  out = out.replace(/\\,/g, ' ')
  out = out.replace(/\\;/g, ' ')
  out = out.replace(/\\quad/g, '  ')
  out = out.replace(/[{}]/g, '')
  out = out.replace(/\\([a-zA-Z]+)/g, '$1')
  return out.trim()
}

function renderKatex(expression: string, displayMode: boolean): string {
  try {
    return katex.renderToString(expression, {
      displayMode,
      output: 'html',
      throwOnError: false,
      strict: false,
      trust: false,
      maxExpand: 1000
    })
  } catch {
    return `<span class="math-plain">${escapeHtml(toReadableMath(expression))}</span>`
  }
}

// 先把公式占位符从 Markdown 中隔离，等净化完成后再回填，避免公式被清洗掉。
export function renderMarkdown(text: string): string {
  const rendered: string[] = []
  const marker = `MATH${crypto.randomUUID().replaceAll('-', '')}TOKEN`
  const parser = new Marked({
    gfm: true,
    breaks: true,
    extensions: [{
      name: 'math',
      level: 'inline',
      start(src: string) {
        const indexes = [src.indexOf('$'), src.indexOf('\\('), src.indexOf('\\[')].filter((i) => i >= 0)
        return indexes.length ? Math.min(...indexes) : undefined
      },
      tokenizer(src: string) {
        const match = src.match(/^\$\$([\s\S]+?)\$\$/) ||
          src.match(/^\\\[([\s\S]+?)\\\]/) ||
          src.match(/^\\\(([^\n]+?)\\\)/) ||
          src.match(/^\$(?!\s|\$)((?:\\.|[^$\n])+?)(?<!\s)\$(?!\d)/)
        if (!match) return undefined
        const expression = (match[1] || '').trim()
        if (!expression) return undefined
        // 像 "$30 和 $40" 这样的普通金额不做公式处理。
        if (match[0].startsWith('$') && !match[0].startsWith('$$') &&
            /^[\d,]+(?:\.\d+)?(?:\s|[，。；：、\u3400-\u9fff]|$)/u.test(expression) &&
            !/[\\=+*/^_]/.test(expression)) return undefined
        return {
          type: 'math',
          raw: match[0],
          text: expression,
          display: match[0].startsWith('$$') || match[0].startsWith('\\[')
        }
      },
      renderer(token) {
        // 模型常把 20% 直接写进公式而不转义百分号。
        const expression = String(token.text).replace(/(?<!\\)%/g, '\\%')
        const index = rendered.push(renderKatex(expression, Boolean(token.display))) - 1
        return `${marker}${index}END`
      }
    }]
  })
  const html = parser.parse(repairEmphasis(text)) as string
  const safeHtml = DOMPurify.sanitize(decorateTables(html), {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['font'],
    FORBID_ATTR: ['style']
  })
  return safeHtml.replace(
    new RegExp(`${marker}(\\d+)END`, 'g'),
    (_match, index: string) => rendered[Number(index)] || ''
  )
}
