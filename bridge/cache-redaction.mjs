const mask = '[redacted]'

// A transcript may start or end inside a key, including a key embedded in JSON
function privateKeys(text) {
  const boundary = /-----(BEGIN|END) [A-Z0-9 -]*PRIVATE KEY(?: BLOCK)?-----/gi
  let result = '', offset = 0, depth = 0

  for (const match of text.matchAll(boundary)) {
    if (match[1].toUpperCase() === 'BEGIN') {
      if (!depth) {
        result += text.slice(offset, match.index) + mask
      }

      depth++
    } else if (!depth) {
      result += mask
      offset = match.index + match[0].length
    } else {
      depth--
      offset = match.index + match[0].length
    }
  }

  return depth ? result : result + text.slice(offset)
}

const field = /(?<![\p{L}\p{N}_-])(?:[\w-]*?(?:password|passwd|secret|token|(?:api|private|access)[-_ ]?key|authorization|cookie|bearer)|пароль|токен(?: доступа)?|секрет|ключ доступа)(?![\p{L}\p{N}_-])/giu
const quotes = { '"': '"', "'": "'", '\x60': '\x60', '«': '»', '“': '”' }

function valuePrefix(name, tail, atLineStart) {
  const explicit = /^["'\x60]?[ \t]*(?:[:=—–]|-(?=\s)|is(?=\s))\s*/i.exec(tail)

  if (explicit) {
    return explicit[0]
  }

  // Accept bare values after flags, auth schemes and standalone labels
  if ((atLineStart && /^[ \t]+\S+[ \t]*(?:\r?\n|$)/.test(tail)) || /^(?:--|bearer$|authorization$)/i.test(name) ||
      /^[ \t]+(?:["'\x60«“]|[^\s]*[\d_+/=])/.test(tail)) {
    return /^[ \t]+/.exec(tail)?.[0]
  }
}

function assignments(text) {
  let result = '', offset = 0

  for (const match of text.matchAll(field)) {
    if (match.index < offset) {
      continue
    }

    const name = match[0]
    const tail = text.slice(match.index + name.length)
    const lineStart = text.lastIndexOf('\n', match.index) + 1
    const separator = valuePrefix(name, tail, !text.slice(lineStart, match.index).trim())

    if (!separator) {
      continue
    }

    const start = match.index + name.length + separator.length
    const value = text.slice(start)
    const quote = quotes[value[0]]

    const header = /(?:authorization|cookie)$/i.test(name) && separator.includes(':') && !separator.startsWith('"')

    if (quote && !header) {
      let end = 1

      while (end < value.length && value[end] !== quote) {
        end += value[end] === '\\' ? 2 : 1
      }

      result += text.slice(offset, start + 1) + mask
      offset = start + end
      continue
    }

    // Keep complete header values and indented continuations out of the cache
    const block = /(?:authorization|cookie|password|passwd|пароль)$/iu.test(name) ||
      /[:\r\n]/.test(separator) || /^(?:[|>]|(?:bearer|basic)\s)/i.test(value)
    const pattern = block ? /^[^\r\n]*(?:\r?\n[ \t]+[^\r\n]*)*/ : /^(?:\\[^\n]|\S)+/u
    const length = pattern.exec(value)?.[0].length

    if (length) {
      result += text.slice(offset, start) + mask
      offset = start + length
    }
  }

  return result + text.slice(offset)
}

function opaque(value, index, text) {
  if (value.length < 40) {
    return value
  }

  const before = text.slice(Math.max(0, index - 40), index)

  if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value) &&
      /(?:\b(?:commit|head|sha(?:-?1|-?256)?|git show|git checkout)|коммит)[\s:=\x60]*$/iu.test(before)) {
    return value
  }

  // Only exempt source paths with an extension and no opaque path component
  if (/^\/?(?:[\w-]+\/)+[\w-]+$/.test(value) && /^\.[a-z0-9]{1,10}\b/i.test(text.slice(index + value.length)) &&
      value.split('/').every(part => part.length < 32)) {
    return value
  }

  return mask
}

export function redactCacheText(text) {
  const safe = privateKeys(text).replace(/:\/\/[^/:\s]*:[^/\s]+@/g, '://' + mask + '@')

  return assignments(safe)
    .replace(/(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA|eyJ)[\w.-]{12,}/gi, mask)
    .replace(/[A-Za-z0-9+/_-]{38,}=*/g, opaque)
}
