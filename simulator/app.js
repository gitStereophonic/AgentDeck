const $ = selector => document.querySelector(selector)
const canvas = $('canvas')
const ctx = canvas.getContext('2d')
const demo = [
  { name: 'Claude', color: '#ff995e', project: 'Player', branch: 'feat/controls' },
  { name: 'Codex', color: '#64ffcf', project: 'AgentDeck', branch: 'main' }
]
let agents = demo
let live = location.protocol === 'http:' && location.hostname === '127.0.0.1'
let lists = [[], []]
const pinned = [null, null]
const picker = $('select')
const mode = $('#mode')
const caption = $('.caption span:last-child')

function displayState(agent) {
  return live ? activityLabels[agent.activity] || agent.label : states[agent.state]
}

const activityLabels = { thinking: 'Думает…', working: 'Работает', edited: 'Правка', searched: 'Поиск' }

function duration(agent) {
  const start = live ? agent.time : agent.since
  const running = !live || agent.status === 'inProgress'
  const ms = running && start != null ? Date.now() - start : agent.durationMs

  if (!Number.isFinite(ms)) {
    return ''
  }

  const seconds = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(seconds / 60)
  const fields = minutes >= 60 ? [Math.floor(minutes / 60), minutes % 60] : [minutes]

  return [...fields, seconds % 60].map(n => String(n).padStart(2, '0')).join(':')
}

function statusColor(agent, fallback) {
  if (agent.status === 'failed') {
    return '#ff737e'
  }

  return agent.state === 2 || agent.status === 'interrupted' ? '#ffe574' : fallback
}

function refresh() {
  agents = demo.map(({ name, color }, index) => {
    const list = lists[index]
    const item = list?.find(row => row.key === pinned[index]) || list?.[0]

    if (!item) {
      if (list) {
        pinned[index] = null
      }

      return { name, color, state: 4, project: '—', label: list ? 'Нет сессий' : 'Недоступен' }
    }

    pinned[index] = item.key

    const last = agents[index]
    const titleStart = last.key === item.key && last.sessionName === item.sessionName ? last.titleStart : tick

    return { name, color, ...item, state: item.pose, titleStart }
  })
  report()
}

function showPicker() {
  const list = lists[selected] || []
  const options = list.map((item, i) => {
    const time = item.time == null ? '—' : new Date(item.time).toTimeString().slice(0, 8)

    return new Option(`${i + 1} · ${item.sessionName} · ${item.project} · ${item.label} · ${time}`, item.key)
  })

  if (!list.length || document.activeElement !== picker) {
    picker.replaceChildren(...options)
    picker.hidden = !list.length
    picker.value = pinned[selected]
  }

  $('#sessions small').textContent = selected
    ? 'Codex · статус в списке · на экране примерная активность и недавние действия'
    : 'Claude Code · статус и время запуска в списке · на экране примерная активность'
}

async function poll() {
  const started = performance.now()

  if (live && !document.hidden) {
    try {
      const response = await fetch('/sessions', {
        headers: { 'X-AgentDeck': '1' }, signal: AbortSignal.timeout(6000)
      })
      const data = await response.json()

      if (!Array.isArray(data) || data.length !== 2) {
        throw new Error()
      }

      lists = data
    } catch {
      lists = [null, null]
    }

    if (live) {
      refresh()
    }
  }

  setTimeout(poll, Math.max(0, 1100 - (performance.now() - started)))
}

picker.onchange = () => {
  pinned[selected] = picker.value
  picker.blur()
  refresh()
}

function setMode() {
  mode.textContent = live ? 'В демо' : 'К сессиям'
  $('#sessions').hidden = !live
  $('#step').textContent = live ? 'Сессия' : 'Состояние'
  agents = demo
  reset()
}
const states = ['Пишет код', 'Думает…', 'Ждёт ответа', 'Готово', 'Спит', 'Прервано', 'Ошибка', 'Правка', 'Поиск']
const actions = ['Изменяет файлы', 'Обдумывает задачу', 'Запустить тесты?', 'Задача завершена', 'Нет активных задач', 'Задача остановлена', 'Сбой задачи', 'Изменил файл', 'Искал в сети']
const keys = [
  'Escape', ...'1234567890-=', 'Backspace',
  'Tab', ...'qwertyuiop[]\\',
  'fn', 'Shift', ..."asdfghjkl;'", 'Enter',
  'Control', 'opt', 'Alt', ...'zxcvbnm,./ '
]
const symbols = [...'!@#$%^&*()_+']
const arrows = { ',': '←', '.': '↓', '/': '→', ';': '↑' }
const labels = { Escape: 'esc', Backspace: 'del', Shift: 'Aa', Control: 'ctrl', Enter: 'ok ↵', ' ': '␣' }
const buttons = new Map()
let selected, detail, audio
let sound = false
let tick = 0
const reduced = matchMedia('(prefers-reduced-motion: reduce)')
const orderKey = 'agentdeck.leftAgent'
let leftAgent = 1

try {
  leftAgent = localStorage.getItem(orderKey) === 'claude' ? 0 : 1
} catch {
  // Keep the default when the browser blocks storage
}

function swapAgents() {
  leftAgent = 1 - leftAgent
  detail = false

  try {
    localStorage.setItem(orderKey, leftAgent ? 'codex' : 'claude')
  } catch {
    // Keep the new order for this page
  }
}

function reset() {
  selected = leftAgent
  detail = false

  if (live) {
    pinned.fill(null)
    refresh()

    return
  }

  const start = Date.now()
  agents.forEach((agent, index) => {
    agent.state = index
    agent.since = start - (index ? 87 : 222) * 1000
  })
  report()
}

function report() {
  const agent = agents[selected]
  caption.textContent = live ? (lists.every(Boolean) ? 'LIVE' : lists.some(Boolean) ? 'ЧАСТИЧНО' : 'НЕТ СВЯЗИ') : 'ДЕМО'

  if (live) {
    showPicker()
  }

  $('output').dataset.status = agent.status || ''
  $('output').dataset.activity = agent.activity || ''
  $('output').textContent = !live && agent.state === 2
    ? agent.name + ' · Запустить тесты?  Y — да, N — нет'
    : [agent.name, agent.sessionName, agent.project, agent.activity && agent.label !== displayState(agent) && agent.label,
      displayState(agent)].filter(Boolean).join(' · ')
  draw()
}

function beep() {
  if (!sound) {
    return
  }

  audio ??= new AudioContext()
  const osc = audio.createOscillator()
  const gain = audio.createGain()
  osc.frequency.value = 480 + selected * 160
  gain.gain.value = 0.05
  gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.09)
  osc.connect(gain).connect(audio.destination)
  osc.start()
  osc.stop(audio.currentTime + 0.1)
}

function change(state) {
  const agent = agents[selected]
  agent.state = state
  agent.since = Date.now()
}

function press(key) {
  const button = buttons.get(key)
  button?.classList.add('down')
  setTimeout(() => button?.classList.remove('down'), 150)
  const state = agents[selected].state

  if (key === 'Tab') {
    swapAgents()
  } else if (key in arrows) {
    selected = 1 - selected
  } else if (key === '1' || key === '2') {
    selected = key === '1' ? leftAgent : 1 - leftAgent
  } else if (key === 'Enter') {
    detail = !detail
  } else if (key === 'Escape' || key === 'Backspace') {
    detail = false
  } else if (live) {
    const list = lists[selected]

    if (key === ' ' && list?.length) {
      const current = list.findIndex(item => item.key === pinned[selected])
      pinned[selected] = list[(current + 1) % list.length].key
      beep()
      refresh()

      return
    }
  } else if (key === ' ') {
    change((state + 1) % states.length)
  } else if (state === 2 && ['y', 'n'].includes(key)) {
    change(key === 'y' ? 1 : 3)
  }

  beep()
  report()
}

keys.forEach((key, i) => {
  const button = document.createElement('button')
  const label = labels[key] || key
  button.textContent = label.toUpperCase()

  if (key === 'Tab') {
    button.title = 'Поменять агентов местами'
  }

  if (key.length > 1) {
    const span = document.createElement('span')
    span.textContent = label
    span.style.background = ({ Escape: '#d84a37', fn: '#d84a37', Shift: '#435ca1', opt: '#198d78' })[key] || ''
    button.replaceChildren(span)
  } else if (key in arrows) {
    const arrow = document.createElement('b')
    arrow.textContent = arrows[key]
    button.prepend(arrow)
  } else if (symbols[i - 1]) {
    const sup = document.createElement('sup')
    sup.textContent = symbols[i - 1]
    button.append(sup)
  }

  button.onclick = () => press(key)
  buttons.set(key, button)
  $('#keys').append(button)
})

const aliases = { ArrowLeft: ',', ArrowRight: '/', ArrowUp: ';', ArrowDown: '.' }
document.querySelectorAll('nav button').forEach(button => {
  button.onclick = () => press(aliases[button.dataset.key] || button.dataset.key)
})
document.addEventListener('keydown', event => {
  if (event.target === picker || event.metaKey || event.ctrlKey || event.altKey ||
      (event.key === 'Tab' && (event.shiftKey || event.target !== document.body))) {
    return
  }

  if (event.target.matches('button:focus-visible') && [' ', 'Enter'].includes(event.key)) {
    return
  }

  const key = aliases[event.key] || (event.code.startsWith('Key') ? event.code.slice(3).toLowerCase() : event.key)

  if (buttons.has(key)) {
    event.preventDefault()

    if (!event.repeat) {
      press(key)
    }
  }
})
document.addEventListener('click', event => {
  if (event.detail && event.target.closest('button')) {
    event.target.closest('button').blur()
  }
})
canvas.onclick = event => {
  if (!detail) {
    selected = event.offsetX < canvas.clientWidth / 2 ? leftAgent : 1 - leftAgent
  }

  press('Enter')
}
$('#reset').onclick = reset
$('#sound').onclick = () => {
  sound = !sound
  $('#sound').setAttribute('aria-pressed', sound)
  $('#waves').setAttribute('d', sound ? 'M16 8q4 4 0 8M19 5q7 7 0 14' : 'm16 10 5 5m0-5-5 5')
  beep()
}

function box(x, y, w, h, color) {
  ctx.fillStyle = color
  ctx.fillRect(x, y, w, h)
}

function text(value, x, y, color = '#f6f5ff', size = 10, align = 'center') {
  ctx.fillStyle = color
  ctx.textAlign = align
  ctx.font = 'bold ' + size + 'px monospace'
  ctx.fillText(value, x, y)
}

const faces = [
  [
    '.xx..........xx.',
    '.xxx........xxx.',
    '.xppxxxxxxxxppx.',
    '.xppxxsxsxxxppx.',
    '.xxxxxxxxxxxxxx.',
    'xxxxxxxxxxxxxxxx',
    'xxxddxxxxxxddxxx',
    'xxxddxxxxxxddxxx',
    'xppxxxwwwwxxxppx',
    'xxxxxwwddwwxxxxx',
    '.xxxxwwwwwwxxxx.',
    '..ssssssssssss..'
  ],
  [
    '.......ww.......',
    '.......xx.......',
    '.......ss.......',
    '..xxxxxxxxxxxx..',
    '.xwwwwwwwwwwwwx.',
    '.xxddddddddddxx.',
    'sxxddxxddxxddxxs',
    'sxxddxxddxxddxxs',
    'sxxddddddddddxxs',
    '.xxddddddddddxx.',
    '.xxxxxxxxxxxxxx.',
    '..ssssssssssss..'
  ]
]

function character(index, x, y) {
  const { color, activity } = agents[index]
  const state = ({ thinking: 1, working: 0, edited: 7, searched: 8 })[activity] ?? agents[index].state
  const phase = (tick + index * 3) % 12
  const asleep = state === 4
  const lift = asleep ? 5 : state === 3 && phase < 3 ? -5 : phase < 6 ? 0 : -2
  const palette = { x: color, s: index ? '#229c99' : '#cd553a', d: '#141731', p: '#fc6560', w: '#fff1cf' }
  box(x - 26, y + 34, 52, 3, '#10132a')
  box(x - 13, y + 20, 26, 12, palette.s)
  faces[index].forEach((row, j) => {
    Array.from(row).forEach((pixel, i) => {
      if (pixel !== '.') {
        const blink = j === 6 && (phase === 11 || asleep)
        const ink = blink && i > 2 && i < 13 ? (index ? 'd' : 'x') : pixel
        box(x - 16 + i * 2, y + lift + j * 2, 2, 2, palette[ink])
      }
    })
  })
  const mark = ['', '.'.repeat(1 + Math.floor(phase / 4)), '?', '✓', 'zZ', 'Ⅱ', '!', '', ''][state]
  text(mark, x + 23, y + 7 + lift, state === 6 ? '#ff737e' : statusColor(agents[index], color), 13)

  for (const side of [-1, 1]) {
    const tap = state === 0 && (phase % 2 ? 1 : -1) === side
    const reach = state === 5 || state === 3 ? 21 : 16
    let hand = tap ? 22 : 26

    if (state === 1 && side === -1) {
      hand = 6 + phase % 4
    } else if (state === 3 || state === 5) {
      hand = state === 3 ? 10 + lift : 16
    }

    box(x + side * reach - 3, y + hand, 6, 5, color)
  }

  if (state === 7) {
    const pen = x + 16 + phase % 5
    box(x + 16, y + 23, 11, 2, '#fff1cf')

    for (let i = 0; i < 6; i++) {
      box(pen + i * 2, y + 20 - i * 2, 4, 4, i === 5 ? '#ff737e' : i ? '#ffd264' : '#fff1cf')
    }
  } else if (state === 8) {
    const lens = x + 11 + Math.abs(phase - 6)
    box(lens, y + 6, 12, 12, '#fff1cf')
    box(lens + 2, y + 8, 8, 8, '#44709f')
    box(lens + 3, y + 9, 3, 3, '#adfaff')
    box(lens + 10, y + 17, 4, 4, '#fff1cf')
    box(lens + 13, y + 20, 4, 4, '#fff1cf')
  }

  box(x - 13, y + 22, 26, 12, '#959dce')
  box(x - 12, y + 23, 24, 11, '#44496e')
  box(x - 16, y + 34, 32, 2, '#babde4')
  text('>_', x, y + 31, '#fff', 8)
}

function sessionTitle(agent, x, y, width) {
  const title = agent.sessionName

  if (!title) {
    return
  }

  ctx.save()
  ctx.beginPath()
  ctx.rect(x - width / 2, y - 11, width, 14)
  ctx.clip()
  ctx.font = 'bold 10px monospace'
  const overflow = Math.max(0, Math.ceil(ctx.measureText(title).width) - width)
  const phase = (reduced.matches ? 0 : (tick - agent.titleStart) * 2) % (overflow + 32)
  const shift = Math.max(0, Math.min(overflow, phase - 16))
  text(title, overflow ? x - width / 2 - shift : x, y, agent.color, 10, overflow ? 'left' : 'center')
  ctx.restore()
}

function draw() {
  const gradient = ctx.createLinearGradient(0, 15, 0, 88)
  gradient.addColorStop(0, '#171941')
  gradient.addColorStop(0.65, '#564588')
  gradient.addColorStop(1, '#ee897f')
  box(0, 0, 240, 135, gradient)

  for (let i = 1; i < 44; i++) {
    box(i * 53 % 240, 19 + i * i % 41, 1, 1, (i + tick) % 8 ? '#b3afe1' : '#fff')
  }

  for (let i = 0; i < 24; i++) {
    const y = 54 + i * 17 % 26
    box(i * 10, y, 11, 92 - y, '#292853')

    for (let j = y + 3; j < 85; j += 6) {
      box(i * 10 + 3, j, 2, 2, j % 4 ? '#72629c' : '#ffb678')
    }
  }

  box(0, 86, 240, 49, '#11172c')
  box(0, 86, 240, 3, '#786a9a')
  box(0, 0, 240, 16, '#0c1124')
  text('AGENT DECK', 6, 12, '#fff', 10, 'left')
  text(live ? (lists[selected] ? 'LIVE' : 'OFF') : 'DEMO', 94, 12, '#959ccc', 9)
  text(new Date().toTimeString().slice(0, 5), 198, 12)
  box(220, 5, 14, 7, '#66edc4')
  box(234, 7, 2, 3, '#66edc4')
  box(230, 6, 3, 5, '#0c1124')
  const agent = agents[selected]

  if (detail) {
    character(selected, 36, 49)
    text(agent.name, 36, 35, agent.color, 12)
    box(69, 21, 166, 62, '#151832')
    const title = agent.project.length > 20 ? agent.project.slice(0, 19) + '…' : agent.project
    const count = lists[selected]?.length || 0
    const number = (lists[selected]?.findIndex(row => row.key === agent.key) ?? -1) + 1
    const time = agent.time ? new Date(agent.time).toTimeString().slice(0, 8) : '—'
    if (agent.sessionName) {
      sessionTitle(agent, 152, 35, 150)
    } else {
      text(title, 76, 36, agent.color, 12, 'left')
    }

    text(live ? number + '/' + count + ' ' + title : agent.branch, 76, 50, '#b4b7e0', 10, 'left')
    text(live ? (selected ? 'Начало ' : 'Запуск ') + time : actions[agent.state], 76, 70, '#fff', 11, 'left')
    const timer = duration(agent)
    text([displayState(agent), timer].filter(Boolean).join('   '), 120, 106, statusColor(agent, agent.color), 12)
  } else {
    agents.forEach(({ name, color, state }, index) => {
      const x = index === leftAgent ? 60 : 180
      const active = index === selected
      text(name, x, 33, color, 12)
      character(index, x, 49)
      sessionTitle(agents[index], x, 99, 112)
      text(displayState(agents[index]), x, live ? 111 : 104, statusColor(agents[index], '#fff'), 11)

      if (active) {
        box(x - 49, live ? 114 : 110, 98, 2, color)
        text('▶', x - 33, 32, color, 8)
      }
    })
  }

  box(0, 117, 240, 18, '#222b46')
  const hint = detail ? 'ESC назад   SPACE ' + (live ? 'сессия' : 'статус') : '1/2 выбор  TAB обмен  ENTER детали'
  text(!live && agent.state === 2 ? 'Тесты?   Y да    N нет' : hint, 120, 130, '#d3dbfb', 10)
}

mode.hidden = !live
mode.onclick = () => {
  live = !live
  setMode()
}
setMode()

if (live) {
  poll()
}
setInterval(() => {
  if (!document.hidden) {
    tick += reduced.matches ? 0 : 1
    draw()
  }
}, 180)
