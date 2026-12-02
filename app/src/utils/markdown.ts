import DOMPurify from 'dompurify'
import katex from 'katex'
import { Marked } from 'marked'

// Insert generated MathML after sanitizing untrusted Markdown; unsafe commands remain disabled.
export function renderMarkdown(text: string): string {
  const renderedMath: string[] = []
  const marker = `MATH${crypto.randomUUID().replaceAll('-', '')}TOKEN`
  const parser = new Marked({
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
        const expression = match[1] || ''
        // Keep ordinary currency such as "$30 and $40" as text.
        if (match[0].startsWith('$') && !match[0].startsWith('$$') &&
            /^[\d,]+(?:\.\d+)?(?:\s|[，。；：、\u3400-\u9fff]|$)/u.test(expression) &&
            !/[\\=+*/^_]/.test(expression)) return undefined
        return { type: 'math', raw: match[0], text: expression, display: match[0].startsWith('$$') || match[0].startsWith('\\[') }
      },
      renderer(token) {
        // Models often write 20% inside formulas without escaping the percent sign.
        const expression = String(token.text).replace(/(?<!\\)%/g, '\\%')
        const index = renderedMath.push(katex.renderToString(expression, {
          displayMode: Boolean(token.display),
          output: 'mathml',
          throwOnError: false,
          trust: false,
          maxExpand: 1000
        })) - 1
        return `${marker}${index}END`
      }
    }]
  })
  const html = DOMPurify.sanitize(parser.parse(text) as string, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['font'],
    FORBID_ATTR: ['style']
  })
  return html.replace(new RegExp(`${marker}(\\d+)END`, 'g'), (_match, index: string) => renderedMath[Number(index)] || '')
}
