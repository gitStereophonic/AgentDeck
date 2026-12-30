const $ = selector => document.querySelector(selector)
const canvas = $('canvas')
const ctx = canvas.getContext('2d')
const demo = [
  { name: 'Claude', color: '#ff995e' },
  { name: 'Codex', color: '#64ffcf' }
]
let agents = demo
const offlineDemo = document.documentElement.hasAttribute('data-offline')
const localBridge = !offlineDemo && location.protocol === 'http:' && location.hostname === '127.0.0.1'
let live = localBridge
let lists = [[], []]
let demoChats = []
let sessionMenu = null
let reviewDemo = null
let otaDemo = null
const pinned = [null, null]
const picker = $('select')
const mode = $('#mode')
const caption = $('.caption span:last-child')

function displayState(agent) {
  if (!live && agent.macPrompt) {
    return agent.macPrompt
  }

  return live ? activityLabels[agent.activity] || agent.label : states[agent.state]
}

const activityLabels = { thinking: 'Думает…', working: 'Работает', edited: 'Правка', searched: 'Поиск' }
const operations = [
  ['commit', 'Commit', 'Локальный коммит'],
  ['push', 'Push', 'Отправка в Git'],
  ['pr', 'PR / MR', 'Создание PR или MR'],
  ['post', 'Публикация', 'Отзыв или комментарий'],
  ['send', 'Сообщение', 'Отправка сообщения'],
  ['deploy', 'Релиз', 'Релиз или деплой'],
  ['commitPush', 'Commit + Push', 'Коммит и отправка']
]
const activityPoses = { thinking: 1, working: 0, edited: 7, searched: 8 }

function demoTurnRunning(state) {
  return state <= 2 || state >= 7
}

function duration(row, agent, compact = false) {
  const start = live ? row.time : row.since
  const running = !agent || (live ? row.status === 'inProgress' : demoTurnRunning(row.state))
  const ms = running && start != null ? Date.now() - start : row.durationMs

  if (!Number.isFinite(ms)) {
    return compact ? '—' : ''
  }

  const seconds = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(seconds / 60)
  const pair = n => String(n).padStart(2, '0')

  if (compact && minutes >= 60) {
    return minutes >= 60000 ? Math.floor(minutes / 1440) + 'д' : Math.floor(minutes / 60) + 'ч ' + pair(minutes % 60) + 'м'
  }

  const fields = minutes >= 60 ? [Math.floor(minutes / 60), minutes % 60] : [minutes]

  return [...fields, seconds % 60].map(pair).join(':')
}

function statusColor(agent, fallback) {
  if (agent.status === 'failed') {
    return '#ff737e'
  }

  return agent.state === 2 || agent.status === 'interrupted' ? '#ffe574' : fallback
}

function contextLabel(sample) {
  if (!sample) {
    return '—'
  }

  if (sample.percent == null) {
    return shortTokens(sample.used)
  }

  return (sample.source === 'estimate' ? '~' : '') + Math.round(sample.percent) + '%'
}

function shortTokens(count) {
  return count < 1000 ? String(count) : Math.round(count / 1000) + 'k'
}

const tokenForms = new Intl.PluralRules('ru')

function tokens(count) {
  const form = tokenForms.select(count)
  const unit = form === 'one' ? 'токен' : form === 'few' ? 'токена' : 'токенов'

  return count.toLocaleString('ru-RU') + ' ' + unit
}

function contextInfo(sample) {
  if (!sample) {
    return 'Контекст —'
  }

  const used = tokens(sample.used)
  const label = 'Контекст ' + contextLabel(sample) + ' · '

  if (sample.source === 'codex') {
    return label + sample.used.toLocaleString('ru-RU') + ' из ' + tokens(sample.limit)
  }

  if (sample.source === 'statusline') {
    return label + used + ' · процент из Claude StatusLine'
  }

  if (sample.source === 'estimate') {
    return label + used + ' · оценка для окна ' + tokens(sample.limit)
  }

  return 'Контекст ' + used + ' · лимит неизвестен'
}

function contextColor(percent) {
  return percent == null ? '#b2bfdc' : percent > 80 ? '#ff858a' : percent >= 60 ? '#ffda79' : '#75f6c6'
}

function contextBar(agent, x) {
  const sample = agent.context
  const percent = sample?.percent
  const color = contextColor(percent)
  const drop = agent.contextDrop
  const progress = drop && !reduced.matches ? Math.min(1, (performance.now() - drop.start) / 900) : 1
  const value = progress < 1 ? percent + (drop.from - percent) * (1 - progress) ** 2 : percent
  box(x - 51, 32, 102, 13, '#131832')

  for (let i = 0; i < 10; i++) {
    const width = Math.round(Math.min(1, Math.max(0, (value ?? 0) / 10 - i)) * 5)
    box(x - 46 + i * 6, 36, 5, 5, '#3f4667')
    box(x - 46 + i * 6, 36, width, 5, color)
  }

  text(contextLabel(sample), x + 46, 42, color, 10, 'right')
}

function refresh() {
  agents = demo.map(({ name, color }, index) => {
    const list = lists[index]
    const item = list?.find(row => row.key === pinned[index]) || list?.[0]

    if (!item) {
      return { name, color, state: 4, project: '—', label: list ? 'Нет сессий' : 'Недоступен' }
    }

    pinned[index] = item.key

    const last = agents[index]
    const titleStart = last.key === item.key && last.sessionName === item.sessionName ? last.titleStart : tick

    // Across a compaction gap keep the comparison point, but never display the old reading
    const previous = last.key === item.key ? last.measured : null
    const measured = item.context ?? previous
    const same = previous && previous.source === item.context?.source
    let contextDrop = same && last.contextDrop && performance.now() - last.contextDrop.start < 900
      ? last.contextDrop : null

    if (same && item.context.percent != null && previous.percent - item.context.percent >= 10) {
      contextDrop = { start: performance.now(), from: previous.percent }
    }

    return { name, color, ...item, state: item.pose, titleStart, measured, contextDrop }
  })
  report()
}

function sampleChats() {
  const now = Date.now()
  const rows = [
    [
      ['Player', 'Управление плеером', 0, 222],
      ['AgentDeck', 'Выбор звука оповещений', 2, 535],
      ['Notes', 'Экспорт в Markdown', 3, 987],
      ['Player', 'Новый экран библиотеки', 4, 1921],
      ['Weather', 'Сборка виджета', 6, 4107]
    ],
    [
      ['AgentDeck', 'Входящие на ADV', 1, 87],
      ['Garden', 'Полив по расписанию', 0, 164],
      ['AgentDeck', 'Сборка прошивки и проверка обновлений по Wi-Fi', 3, 371],
      ['Web', 'Мобильная вёрстка', 3, 48],
      ['Player', 'Ревью интерфейса', 5, 29]
    ]
  ]

  const samples = [
    [{ used: 348000, limit: 400000, percent: 87, source: 'estimate' },
      { used: 120000, limit: 1000000, percent: 30, source: 'statusline' }],
    [{ used: 156000, limit: 260000, percent: 60, source: 'codex' },
      { used: 62400, limit: 260000, percent: 24, source: 'codex' }]
  ]

  const clean = {
    state: 'ready', source: 'cwd', branch: 'main', head: 'ab12cd34', upstream: true, ahead: 0, behind: 0,
    changed: 0, staged: 0, unstaged: 0, untracked: 0, conflicts: 0
  }
  const inboxWork = { ...clean, branch: 'feat/inbox', ahead: 2, changed: 5, staged: 2, unstaged: 3, untracked: 1 }
  const git = [
    [
      { ...clean, branch: 'feat/controls', behind: 3, changed: 2, unstaged: 1, conflicts: 1 },
      inboxWork, { state: 'none' }, { ...clean, worktree: 'library', branch: 'feat/library', upstream: false },
      { state: 'unavailable' }
    ],
    [
      inboxWork, clean, { ...clean, branch: null, worktree: 'build', upstream: false },
      { ...clean, branch: 'fix/layout', source: 'activity', ahead: 2, behind: 1 }, { state: 'ambiguous' }
    ]
  ]

  return rows.map((list, agent) => list.map(([project, sessionName, state, seconds], i) => ({
    ...demo[agent], project, sessionName, state, key: 'sample-' + agent + '-' + i,
    git: { repository: project, ...git[agent][i] },
    context: samples[agent][i] ?? null,
    since: now - seconds * 1000, durationMs: seconds * 1000, titleStart: tick
  })))
}

function sessionRows(agent) {
  return live ? lists[agent] : demoChats[agent]
}

function sessionView() {
  const { agent, keys } = sessionMenu
  const rows = sessionRows(agent)
  const index = rows?.findIndex(row => row.key === keys[agent]) ?? -1
  const first = Math.max(0, Math.min(index - 1, (rows?.length || 0) - 3))
  const missing = !rows ? 'Нет связи' : !rows.length ? 'Нет сессий' : index < 0 ? 'Чат недоступен' : ''

  return { agent, rows, index, first, missing }
}

function selectChat(agent, row) {
  sessionMenu = null
  selected = agent

  if (live) {
    pinned[agent] = row.key
    refresh()
  } else {
    row.titleStart = tick
    agents[agent] = row
    report()
  }
}

function sessionKey(key) {
  if (!sessionMenu) {
    sessionMenu = { agent: selected, keys: agents.map(agent => agent.key), start: tick }
  } else if (['l', 'Escape', 'Backspace'].includes(key)) {
    sessionMenu = null
  } else if (['1', '2', ',', '/'].includes(key)) {
    sessionMenu.agent = key === '1' ? leftAgent : key === '2' ? 1 - leftAgent : 1 - sessionMenu.agent
    sessionMenu.start = tick
  } else {
    const { agent, rows, index } = sessionView()

    if (key === 'Enter' && index >= 0) {
      selectChat(agent, rows[index])

      return
    }

    if (!rows?.length || ![';', '.', ' '].includes(key)) {
      return
    }

    let next = 0

    if (key === ';') {
      next = index > 0 ? index - 1 : rows.length - 1
    } else if (index >= 0 && index < rows.length - 1) {
      next = Math.min(index + (key === ' ' ? 3 : 1), rows.length - 1)
    }

    sessionMenu.keys[agent] = rows[next].key
    sessionMenu.start = tick
  }

  report()
}

function reportSessionMenu() {
  const controls = $('#sessionControls')
  const agent = sessionMenu.agent

  if (!sessionMenu.keys[agent]) {
    sessionMenu.keys[agent] = agents[agent].key
  }

  const { rows, index, missing } = sessionView()
  const row = rows?.[index]
  controls.style.setProperty('--accent', demo[agent].color)

  for (const [pos, id] of [leftAgent, 1 - leftAgent].entries()) {
    const tab = controls.querySelector('[data-key="' + (pos + 1) + '"]')
    const label = demo[id].name + ' · ' + (sessionRows(id)?.length ?? '—')

    if (tab.textContent !== label) {
      tab.textContent = label
    }

    tab.setAttribute('aria-pressed', String(id === agent))
  }

  for (const button of controls.querySelectorAll('[data-key^="Arrow"]')) {
    button.disabled = !rows?.length || (rows.length === 1 && index === 0)
  }

  controls.querySelector('[data-key="Enter"]').disabled = !row
  caption.textContent = 'СЕССИИ · ' + (live ? 'LIVE' : 'ДЕМО')
  const output = $('output')
  output.dataset.status = ''
  output.dataset.activity = ''
  const label = row ? [row.key === agents[agent].key ? '✓ Выбрано' : null, row.project, row.sessionName].filter(Boolean).join(' · ')
    : (missing + (rows?.length ? ' · Выбери другую сессию стрелками' : ''))

  if (output.textContent !== label) {
    output.textContent = label
  }
}

function drawSessionMenu() {
  const { agent, rows, index, first, missing } = sessionView()
  const focused = rows?.[index]
  const meta = $('#sessionMeta')
  const clockLabel = agent ? 'Время хода' : 'Время сессии'
  const info = focused ? [displayState(focused), clockLabel + ' ' + duration(focused, agent, true),
    contextInfo(focused.context)].join(' · ') : ''

  if (meta.textContent !== info) {
    meta.textContent = info
  }

  const muted = '#b2bfdc'
  const accent = demo[agent].color
  box(0, 0, 240, 135, '#0d1325')
  box(0, 0, 240, 19, '#1e2943')

  for (const [pos, id] of [leftAgent, 1 - leftAgent].entries()) {
    const x = pos * 94

    if (id === agent) {
      box(x, 0, 94, 19, '#2c3e55')
      box(x + 4, 17, 86, 2, accent)
    }

    text(demo[id].name, x + 47, 13, id === agent ? accent : muted, 11)
  }

  text(index >= 0 ? (index + 1) + '/' + rows.length : '—', 214, 13, muted)
  box(0, 117, 240, 18, '#1e2943')

  if (!rows?.length) {
    text(missing, 120, 70, muted, 11)
    text('← → агент   ESC назад', 120, 130, muted)

    return
  }

  for (const [i, row] of rows.slice(first, first + 3).entries()) {
    const y = 20 + i * 32
    const focus = first + i === index
    const current = row.key === agents[agent].key
    const state = live ? row.pose : row.state
    const ink = state === 6 ? '#ff8989' : state === 2 || state === 5 ? '#ffda79'
      : state === 3 ? '#87edc4' : state === 4 ? muted : '#8cc7ff'

    if (focus) {
      box(0, y, 240, 31, '#253956')
      box(0, y, 3, 31, accent)
    }

    if (current) {
      text('✓', 12, y + 13, accent, 12)
    }

    const title = { sessionName: row.sessionName, titleStart: focus ? sessionMenu.start : tick, color: '#f2f6ff' }
    sessionTitle(title, 107, y + 13, 172, true)
    text(contextLabel(row.context), 234, y + 13, contextColor(row.context?.percent), 10, 'right')
    text(fitLabel(row.project, 84), 21, y + 26, muted, 10, 'left')
    text(fitLabel(displayState(row), 76), 109, y + 26, ink, 10, 'left')
    text(duration(row, agent, true), 234, y + 26, muted, 10, 'right')
  }

  text(missing ? 'Выбери чат заново   ↑ ↓' : 'ESC назад   ↑↓ чат   Enter выбрать', 120, 130, missing ? '#ffda79' : muted)
}

function gitInfo(agent) {
  const git = agent.git

  if (!agent.key) {
    return { message: agent.label }
  }

  if (git?.state !== 'ready') {
    const states = {
      loading: 'Проверяю Git…', none: 'Репозиторий не найден',
      ambiguous: 'Несколько рабочих копий', unavailable: 'Git недоступен'
    }

    return { message: states[git?.state] || 'Нет данных Git от Bridge' }
  }

  const repo = [git.repository, git.worktree].filter(Boolean).join(' / ')
  const branch = git.branch || 'HEAD · ' + git.head
  const source = git.source === 'activity' ? 'По истории' : ''
  let sync = 'Нет upstream'

  if (!git.head) {
    sync = 'Ещё нет коммитов'
  } else if (!git.branch) {
    sync = 'HEAD вне ветки'
  } else if (git.upstream) {
    sync = git.ahead == null || git.behind == null ? 'Нет данных для сравнения'
      : git.ahead || git.behind ? '↑ Впереди ' + git.ahead + '   ↓ Позади ' + git.behind : 'Совпадает с upstream'
  }

  return { repo, branch, source, sync }
}

function gitSummary(agent) {
  const { repo, branch, source, sync, message } = gitInfo(agent)
  const git = agent.git
  const parts = [agent.name, agent.sessionName, 'Git']

  if (message) {
    parts.push(message)
  } else {
    parts.push(source, repo, branch, 'Файлов ' + git.changed, 'В индексе ' + git.staged,
      'Вне индекса ' + git.unstaged, 'Новых ' + git.untracked, 'Конфликтов ' + git.conflicts,
      sync, live ? 'По локальным данным Git' : 'Демо')
  }

  return parts.filter(Boolean).join(' · ')
}

function drawGit(agent) {
  const { repo, branch, source, sync, message } = gitInfo(agent)
  const git = agent.git
  const muted = '#b2c0df'
  const mint = '#85f3cc'
  const yellow = '#ffda79'
  const red = '#ff8e92'
  box(0, 0, 240, 135, '#0d1325')
  box(0, 0, 240, 19, '#1e2943')
  text('GIT', 7, 13, agent.color, 11, 'left')
  text(fitLabel(agent.sessionName || '—', 152), 36, 13, '#fff', 10, 'left')
  text(agent.name, 233, 13, agent.color, 10, 'right')
  box(0, 117, 240, 18, '#1e2943')
  text('F назад   ↑↓ чат   ← → агент   L список', 120, 129, muted, 9)

  if (message) {
    text(message, 120, 64, git?.state === 'ambiguous' ? yellow : '#fff', 12)
    text(fitLabel(agent.project, 220), 120, 83, muted)

    return
  }

  const changed = git.changed ? 'Файлов ' + git.changed : 'Чисто'
  text(fitLabel(repo, 142, 11), 7, 34, '#fff', 11, 'left')
  text(changed, 233, 34, git.conflicts ? red : git.changed ? yellow : mint, 10, 'right')
  box(9, 41, 2, 10, agent.color)
  box(11, 46, 5, 2, agent.color)
  box(14, 42, 2, 4, agent.color)
  box(8, 40, 4, 3, agent.color)
  box(13, 40, 4, 3, agent.color)
  box(8, 50, 4, 3, agent.color)
  const width = source ? 142 : 210
  sessionTitle({ sessionName: branch, titleStart: agent.titleStart, color: agent.color }, 23 + width / 2, 50, width, true)
  text(source, 233, 50, yellow, 10, 'right')

  const columns = [
    ['Индекс', git.staged, mint], ['Правки', git.unstaged, '#97c4ff'],
    ['Новые', git.untracked, yellow], ['Конфликт', git.conflicts, red]
  ]

  for (const [i, [label, count, color]] of columns.entries()) {
    const x = 30 + i * 60
    box(x - 28, 59, 56, 35, '#1a233b')
    text(count > 9999 ? '9999+' : count, x, 75, count ? color : muted, 14)
    text(label, x, 89, muted)
  }

  text(fitLabel(sync, 230, 11), 120, 109, git.behind ? yellow : '#fff', 11)
}

function showPicker() {
  const list = lists[selected] || []
  const options = list.map((item, i) => {
    const time = item.time == null ? '—' : new Date(item.time).toTimeString().slice(0, 8)

    return new Option(`${i + 1} · ${contextLabel(item.context)} · ${item.sessionName} · ${item.project} · ${item.label} · ${time}`, item.key)
  })

  if (!list.length || document.activeElement !== picker) {
    picker.replaceChildren(...options)
    picker.hidden = !list.length
    picker.value = pinned[selected]
  }

  $('#sessions small').textContent = contextInfo(agents[selected].context) + ' · Анимация активности приблизительная'
}

let bridgeProbe
let diagnostics = false
let scenario = 0

const connections = [
  {
    name: 'Кафе', route: 'REMOTE', rssi: -67, funnel: 'Подключён', ms: 184,
    hint: 'ADV получает статусы через Funnel. Ответ Mac включает время обработки запроса'
  },
  {
    name: 'Дома', route: 'LOCAL', rssi: -46, funnel: 'В резерве', ms: 23,
    hint: 'Mac отвечает по локальной сети. Funnel остаётся в резерве'
  },
  {
    name: 'Слабый Wi-Fi', route: 'REMOTE', rssi: -83, funnel: 'Подключён', ms: 1120,
    hint: 'Сигнал слабый. Подойди ближе к точке доступа и проверь время ответа ещё раз'
  },
  {
    name: 'Сверка часов', route: 'FIND MAC', rssi: -55, funnel: 'Сверка часов',
    hint: 'ADV ждёт синхронизации времени для проверки сертификата. Если ожидание затянулось, попробуй другую сеть'
  },
  {
    name: 'Сбой Funnel', route: 'FIND MAC', rssi: -58, funnel: 'Сбой соединения', age: 17,
    hint: 'Не удалось установить соединение. Проверь доступ в интернет и состояние Funnel на Mac'
  },
  {
    name: 'Нет ответа', route: 'FIND MAC', rssi: -62, funnel: 'Нет ответа Bridge', age: 43,
    hint: 'Туннель открылся, но Bridge не ответил. Проверь службу Cardputer на Mac'
  },
  {
    name: 'Канал команд', route: 'LOCAL', rssi: -51, funnel: 'В резерве', ms: 34, failed: true,
    hint: 'Статусы приходят, но проверка канала команд не прошла. Проверь службу Cardputer и доступ по локальной сети'
  },
  {
    name: 'Без Wi-Fi', route: 'NO WI-FI', funnel: 'В резерве',
    hint: 'Нет подключения к точке доступа. На ADV нажми W и выбери сеть 2,4 ГГц'
  }
]

function connectionKey(key) {
  if (!diagnostics) {
    diagnostics = true
  } else if (['Escape', 'Backspace', 'h'].includes(key)) {
    diagnostics = false
  } else if (!live && (key === ',' || key === '/')) {
    scenario = (scenario + connections.length + (key === '/' ? 1 : -1)) % connections.length
  } else if (!live && key === 'w') {
    diagnostics = false
    wifiScreen('scan')

    return
  } else {
    return
  }

  report()
}

function reportConnection() {
  const sample = connections[scenario]
  caption.textContent = live ? 'СВЯЗЬ · LIVE' : 'СВЯЗЬ · ДЕМО'
  $('#connectionControls div').hidden = live
  $('#connectionCase').textContent = (scenario + 1) + '/' + connections.length + ' · ' + sample.name
  const hint = live ? 'Здесь измеряется ответ Bridge браузеру. Уровень Wi-Fi, Funnel и канал команд устройства проверяй на ADV клавишей H' : sample.hint

  if ($('output').textContent !== hint) {
    $('output').textContent = hint
  }
}

function connectionAge(seconds) {
  if (seconds == null) {
    return 'Нет данных'
  }

  if (seconds < 60) {
    return seconds + ' с назад'
  }

  return seconds < 3600 ? Math.floor(seconds / 60) + ' мин назад' : Math.floor(seconds / 3600) + ' ч назад'
}

function drawConnection() {
  const mint = '#64ffcf'
  const muted = '#b2bfdc'
  const yellow = '#ffda79'
  const red = '#ff8989'
  const blue = '#8cc7ff'
  const sample = connections[scenario]
  const { last, ms, error } = bridgeProbe
  const age = last == null ? null : Math.floor((performance.now() - last) / 1000)
  const fresh = last != null && performance.now() - last <= 6500
  const online = live ? fresh && !error : sample.ms != null
  const route = live ? 'BROWSER' : sample.route
  const color = online ? mint : !live && !sample.rssi ? red : yellow

  function line(index, label, value, ink) {
    const y = 30 + index * 16
    text(label, 9, y, muted, 11, 'left')
    text(value, 231, y, ink, 11, 'right')
  }

  box(0, 0, 240, 135, '#0d1325')
  box(0, 0, 240, 18, '#1e2943')
  text('ДИАГНОСТИКА', 9, 13, '#fff', 11, 'left')
  box(157, 7, 4, 4, color)
  text(route, 198, 13, color, 11)

  if (live) {
    const status = error || (online ? 'На связи' : last == null ? 'Ожидание' : 'Устарел')
    line(0, 'Канал', 'HTTP на Mac', blue)
    line(1, 'Bridge', status, online ? mint : yellow)

    for (const [i, id] of [1, 0].entries()) {
      const rows = lists[id]
      const count = !online ? '—' : rows ? String(rows.length) : 'Недоступен'
      line(i + 2, demo[id].name, count, !online ? muted : rows ? mint : yellow)
    }
  } else {
    const signal = sample.rssi
    line(0, 'Wi-Fi', signal ? signal + ' dBm' : 'Нет сети', !signal ? red : signal < -75 ? yellow : mint)

    if (signal) {
      for (let i = 0; i < 4; i++) {
        box(120 + i * 6, 29 - i * 2, 4, 2 + i * 2, signal >= -90 + i * 12 ? mint : '#415574')
      }
    }

    line(1, 'Funnel', sample.funnel, !signal || route === 'LOCAL' ? muted : online ? mint : yellow)
    const bridge = online ? 'На связи' : sample.age ? 'Устарел' : signal ? 'Ожидание' : '—'
    const control = !online ? '—' : sample.failed ? 'Сбой' : route === 'REMOTE' ? 'Через Funnel' : 'Проверен'
    line(2, 'Bridge', bridge, online ? mint : muted)
    line(3, 'Канал команд', control, sample.failed ? red : online ? mint : muted)
  }

  line(4, 'Ответ Mac', online ? (live ? ms : sample.ms) + ' мс' : '—', online ? blue : muted)
  line(5, 'Обновлено', connectionAge(live ? age : online ? 0 : sample.age), online ? '#fff' : muted)
  box(0, 116, 240, 19, '#1e2943')
  text(live ? 'Браузер → Bridge     Esc назад' : 'Демо   ← → сценарий   Esc назад', 120, 129, muted, 10)
}

async function poll() {
  const started = performance.now()
  const probe = bridgeProbe

  if (live && !document.hidden) {
    try {
      const response = await fetch('/sessions', {
        headers: { 'X-AgentDeck': '1' }, signal: AbortSignal.timeout(6000)
      })

      if (!response.ok) {
        throw new Error('HTTP ' + response.status)
      }

      const data = await response.json()

      const validList = list => list === null || (Array.isArray(list) && list.every(row => row?.key))

      if (!Array.isArray(data) || data.length !== 2 || !data.every(validList)) {
        throw new SyntaxError()
      }

      if (live && probe === bridgeProbe) {
        probe.last = performance.now()
        probe.ms = Math.round(probe.last - started)
        probe.error = ''
        observeAlerts(data)
        lists = data
      }
    } catch (error) {
      if (live && probe === bridgeProbe) {
        probe.error = error instanceof SyntaxError ? 'Формат ответа' :
          /^HTTP \d{3}$/.test(error.message) ? error.message : 'Нет ответа'
        lists = [null, null]
      }
    }

    if (live && probe === bridgeProbe) {
      refresh()
      syncInbox()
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
  bridgeProbe = { last: null, ms: null, error: '' }
  lists = [[], []]
  mode.textContent = live ? 'В демо' : 'К сессиям'
  $('#sessions').hidden = !live
  $('#step').textContent = live ? 'Сессия' : 'Состояние'
  agents = demo
  reset()
}
const states = ['Пишет код', 'Думает…', 'Ждёт ответа', 'Готово', 'Спит', 'Прервано', 'Ошибка', 'Правка', 'Поиск']
const actions = ['Изменяет файлы', 'Обдумывает задачу', 'Запустить тесты?', 'Задача завершена', 'Нет активных задач', 'Задача остановлена', 'Сбой задачи', 'Изменил файл', 'Искал в сети']
const effectsPanel = $('#effects')
operations.forEach(([key, title, description]) => {
  const pose = states.length
  states.push(title)
  actions.push(description)
  activityLabels[key] = title
  activityPoses[key] = pose
  const button = document.createElement('button')
  button.textContent = title
  button.title = 'Демо · ' + description
  button.onclick = () => {
    if (!live && !wifi) {
      change(pose)
      report()
    }
  }
  effectsPanel.append(button)
})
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
let gitOpen = false
const letterKeys = 'ygdcpbtmansx'
const numberKeys = '34567890'
const guarded = new Set(['commit', 'push', 'commit n push', 'post', 'merge', 'delete', 'отправляй клоду',
  '/exit', '/remote-control', '/restart', '/clear', '/compact'])

function needsCheck(command) {
  return guarded.has(command.toLowerCase())
}

let preview = null
const composer = $('#composer')
const message = $('#message')
const submit = $('#submit')
const cancel = $('#cancel')
const results = {
  delivered: 'Доставлено · текст найден в истории сессии',
  compacted: 'Claude подтвердил сжатие контекста',
  context_shown: 'Расход контекста показан в терминале Claude на Mac',
  queued: 'Принято в очередь Codex · доставка пока не подтверждена. Не дублируй сообщение',
  duplicate: 'Повтор заблокирован · проверь историю сессии',
  stale: 'Сессия изменилась · ничего не отправлено',
  unavailable: 'Адресат недоступен · ничего не отправлено',
  unsupported: 'Закрой чат в Claude и открой его через deck-claude --resume на Mac',
  rejected: 'Не отправлено · проверь доступность CLI и состояние сессии',
  invalid: 'Не отправлено · проверь текст сообщения',
  uncertain: 'Не удалось подтвердить доставку · проверь чат перед повтором',
  demo: 'Демо завершено · ничего не отправлено'
}
let draft = null

function openComposer(text = '', agent = agents[selected]) {
  if (live && !agent.key) {
    return
  }

  draft = {
    live, agent: agent.name, key: agent.key, revision: agent.revision,
    fromInbox: !!inbox, codex: agent.name === 'Codex',
    stage: text ? 'confirm' : 'edit'
  }
  composer.style.setProperty('--accent', agent.color)
  $('#route').textContent = [live ? 'LIVE' : 'ДЕМО', agent.name, agent.project, live && agent.key?.slice(0, 6)].filter(Boolean).join(' · ')
  $('#recipient').textContent = agent.sessionName || agent.project
  message.value = text
  renderComposer()
  composer.showModal()

  if (text) {
    cancel.focus()
  } else {
    message.focus()
  }
}

function deliveryChannel(slash, problem) {
  if (!draft.live) {
    return 'Тренировка без отправки'
  }

  if (draft.codex) {
    return 'Codex получит текст через очередь. Занятая сессия может прочитать его позже.'
  }

  if (!slash) {
    return 'Claude получит сообщение от другого агента. Оно не даёт разрешений.'
  }

  if (draft.stage === 'done') {
    return 'Команда для Claude в GNU Screen'
  }

  if (problem && draft.stage !== 'sending') {
    return 'Слеш-команды доступны в свободной сессии deck-claude на Mac.'
  }

  if (message.value === '/compact') {
    return 'После подтверждения Claude сожмёт историю этого чата. Оставь строку ввода в терминале пустой.'
  }

  return 'Расход контекста появится в терминале Claude на Mac. Оставь строку ввода пустой.'
}

function renderComposer() {
  const agent = draft.live && draft.fromInbox
    ? lists[draft.codex ? 1 : 0]?.find(row => row.key === draft.key)
    : agents[selected]
  const editing = draft.stage === 'edit'
  const sending = draft.stage === 'sending'
  const done = draft.stage === 'done'
  const slash = draft.live && !draft.codex && message.value.trimStart().startsWith('/')
  const guardedText = needsCheck(message.value.trim())
  let problem = ''

  if (draft.live && (!agent || draft.key !== agent.key || draft.revision !== agent.revision ||
      (!draft.fromInbox && draft.agent !== agent.name))) {
    problem = 'Адресат или ход изменился. Скопируй текст и заново выбери сессию'
  } else if (draft.live && !agent.canSend) {
    problem = draft.codex ? 'Состояние чата неизвестно' : 'Нужна свободная интерактивная сессия Claude'
  } else if (slash && !['/compact', '/context'].includes(message.value)) {
    problem = 'Доступны только /context и /compact без пробелов и аргументов'
  } else if (slash && !agent.canSlash) {
    problem = results.unsupported
  }

  const channel = deliveryChannel(slash, problem)

  if ($('#channel').textContent !== channel) {
    $('#channel').textContent = channel
  }

  $('#voice').hidden = !editing || !localBridge
  message.readOnly = !editing || !!recording
  cancel.textContent = done ? 'Закрыть' : 'Отмена'
  cancel.disabled = sending
  submit.hidden = done
  submit.disabled = sending || done || !!recording || !!problem || !message.value.trim() || !!draft.arming
  const action = slash ? 'Выполнить' : draft.live ? 'Отправить' : 'Имитировать'
  submit.textContent = sending ? 'Отправляю…' : editing ? 'Проверить' : action
  const success = ['delivered', 'compacted', 'context_shown', 'demo'].includes(draft.result)
  composer.dataset.warning = String(done ? !success : !!problem || guardedText)
  const check = guardedText ? 'Проверь действие и адресата перед подтверждением' : 'Проверь текст и адресата'
  const result = slash && draft.result === 'unavailable'
    ? 'Проверь, что Claude свободен и строка ввода пуста' : results[draft.result]
  const progress = slash ? 'Жду подтверждения от Claude…' : 'Жду подтверждения доставки…'
  const status = done ? result : sending ? progress :
    problem || (editing ? 'Enter добавляет строку · Esc отменяет' : check)

  if ($('#delivery').textContent !== status) {
    $('#delivery').textContent = status
  }
}

message.oninput = renderComposer
cancel.onclick = () => composer.close()
composer.oncancel = event => {
  if (draft?.stage === 'sending') {
    event.preventDefault()
  }
}
composer.onclose = () => {
  draft = null
  cancelVoice()
  preview = null
  message.value = ''
  report()
}
submit.onclick = async () => {
  if (!draft || submit.disabled || !['edit', 'confirm'].includes(draft.stage)) {
    return
  }

  if (draft.stage === 'edit') {
    draft.stage = 'confirm'
    draft.arming = true
    const current = draft
    setTimeout(() => {
      if (draft === current) {
        draft.arming = false
        renderComposer()
      }
    }, 600)
    renderComposer()
    cancel.focus()

    return
  }

  draft.stage = 'sending'
  renderComposer()
  let result = 'demo'

  if (draft.live) {
    const { key, agent, revision } = draft

    try {
      const response = await fetch('/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-AgentDeck': '1' },
        body: JSON.stringify({ agent, key, revision, text: message.value, requestId: crypto.randomUUID() }),
        signal: AbortSignal.timeout(32000)
      })
      const { state } = await response.json()
      result = Object.hasOwn(results, state) ? state : 'uncertain'
    } catch {
      result = 'uncertain'
    }
  }

  draft.result = result
  draft.stage = 'done'
  renderComposer()
  cancel.focus()
}
const settingsKey = 'agentdeck.panel.v1'
const timers = [15, 30, 60, 120, 300, 0]
const fields = [
  { title: 'Яркость', min: 1, hint: 'Яркость экрана днём · ночью не выше 20%' },
  { title: 'Гасить через', choices: ['15 с', '30 с', '1 мин', '2 мин', '5 мин', 'Никогда'] },
  { title: 'Будить при ответе', choices: ['Нет', 'Да'], hint: 'Включать экран, когда агент ждёт ответа или закончил работу' },
  { title: 'Профиль', choices: ['Обычный', 'Без звука', 'Ночной'] },
  { title: 'Codex', agent: 1, hint: 'Один высокий сигнал' },
  { title: 'Claude', agent: 0, hint: 'Два тихих низких сигнала' }
]
const maxValue = field => field.choices ? field.choices.length - 1 : 10
let preferences = [6, 2, 1, 0, 5, 5]
let panel = null
let setting = 0
let asleep = false
let lastInput = performance.now()
let storageUnavailable = false

try {
  const saved = JSON.parse(localStorage.getItem(settingsKey))

  if (Array.isArray(saved) && saved.length === fields.length && fields.every((field, i) =>
    Number.isInteger(saved[i]) && saved[i] >= (field.min || 0) && saved[i] <= maxValue(field))) {
    preferences = saved
  }
} catch {
  storageUnavailable = true
}

function wake() {
  const wasOff = asleep
  lastInput = performance.now()
  asleep = false
  updateScreen()

  if (wasOff) {
    report()
  }

  return wasOff
}

function updateScreen() {
  const [brightness, delay, , profile] = panel || preferences

  if (composer.open || otaDemo) {
    lastInput = performance.now()
  }

  const idle = performance.now() - lastInput
  const timeout = timers[delay] * 1000

  if (!asleep && timeout && idle >= timeout) {
    asleep = true
    report()
  }

  const dim = timeout && idle >= Math.min(timeout / 2, 30000)
  const level = profile === 2 ? Math.min(2, brightness) : brightness
  const factor = asleep ? 0 : dim ? 0.24 : 0.46 + 0.09 * level
  canvas.style.filter = 'brightness(' + factor + ')'
}

function playSignal(agent, test = false, offset = 0) {
  const config = panel || preferences
  const level = config[agent ? 4 : 5]

  if ((!test && !sound) || !level || config[3] || composer.open || !window.AudioContext) {
    return
  }

  audio ??= new AudioContext()

  if (audio.state !== 'running') {
    audio.resume().catch(() => {})
  }

  const length = agent ? 0.1 : 0.055

  for (const delay of agent ? [0] : [0, 0.12]) {
    const start = audio.currentTime + offset + delay
    const osc = audio.createOscillator()
    const gain = audio.createGain()
    osc.frequency.value = agent ? 1320 : 840
    gain.gain.setValueAtTime(0, start)
    gain.gain.linearRampToValueAtTime((agent ? 0.01 : 0.005) * level, start + 0.008)
    gain.gain.setValueAtTime((agent ? 0.01 : 0.005) * level, start + length - 0.008)
    gain.gain.linearRampToValueAtTime(0, start + length)
    osc.connect(gain).connect(audio.destination)
    osc.start(start)
    osc.stop(start + length)
  }
}

function alertAgent(agent, offset = 0) {
  const config = panel || preferences

  if (config[2] && config[3] !== 2) {
    wake()
  }

  playSignal(agent, false, offset)
}

function observeAlerts(next) {
  let offset = 0

  for (const id of [1, 0]) {
    const notified = next[id]?.some(row => {
      const previous = lists[id]?.find(old => old.key === row.key)
      const finished = row.pose === 3 || (id === 0 && row.pose === 4)

      return previous && ((previous.pose !== 2 && row.pose === 2) || (previous.pose === 0 && finished))
    })

    if (notified) {
      alertAgent(id, offset)
      offset += 0.35
    }
  }
}

function overridden(i) {
  return (panel[3] === 2 && (i === 0 || i === 2)) || (panel[3] !== 0 && i >= 4)
}

function shownValue(i) {
  if (overridden(i)) {
    return i === 0 ? Math.min(2, panel[0]) : 0
  }

  return panel[i]
}

function settingText(i) {
  const n = shownValue(i)

  return fields[i].choices?.[n] ?? (n ? n * 10 + '%' : 'Выкл')
}

function settingsKeypress(key) {
  const field = fields[setting]

  if (!panel) {
    panel = [...preferences]
    setting = 0
  } else if (key === 'Enter') {
    preferences = panel
    panel = null

    try {
      localStorage.setItem(settingsKey, JSON.stringify(preferences))
      storageUnavailable = false
    } catch {
      storageUnavailable = true
    }
  } else if (['o', 'Escape', 'Backspace'].includes(key)) {
    panel = null
  } else if (key === '.' || key === ';') {
    setting = (setting + fields.length + (key === '.' ? 1 : -1)) % fields.length
  } else if (!overridden(setting) && (key === ',' || key === '/')) {
    panel[setting] = Math.max(field.min || 0, Math.min(maxValue(field), panel[setting] + (key === '/' ? 1 : -1)))
  } else if (key === ' ' && field.agent != null) {
    playSignal(field.agent, true)
  }

  updateScreen()
  report()
}

function settingsHint() {
  const field = fields[setting]
  const night = panel[3] === 2

  if (overridden(setting)) {
    return 'Значение задано профилем · переключись на обычный, чтобы изменить'
  }

  if (setting === 1) {
    const timeout = timers[panel[1]]
    const dim = Math.min(timeout / 2, 30).toLocaleString('ru-RU')

    return timeout ? 'Экран потускнеет через ' + dim + ' с и погаснет через ' + timeout + ' с'
      : 'Экран останется включённым · Z на главном экране погасит его вручную'
  }

  if (night) {
    return 'Ночной режим · яркость до 20%, без звука и пробуждения от уведомлений'
  }

  if (setting === 3 || field.agent != null) {
    if (panel[3]) {
      return 'Все сигналы отключены · уровни громкости сохраняются'
    }

    if (field.agent != null) {
      return panel[setting] ? field.hint + ' · пробел для проверки' : 'Уведомления этого агента без звука'
    }

    return 'Обычный режим · звук каждого агента настраивается отдельно'
  }

  return field.hint
}

function reportSettings() {
  const field = fields[setting]
  caption.textContent = 'ЭКРАН И ЗВУК'
  $('#settingValue').textContent = field.title + '\n' + settingText(setting)
  $('#settingsControls [data-key="ArrowLeft"]').disabled = overridden(setting) || panel[setting] === (field.min || 0)
  $('#settingsControls [data-key="ArrowRight"]').disabled = overridden(setting) || panel[setting] === maxValue(field)
  $('#settingsControls [data-key=" "]').disabled = field.agent == null || !!panel[3] || !panel[setting]
  const hint = settingsHint() + (storageUnavailable ? ' · Только в этой вкладке' : '')

  if ($('output').textContent !== hint) {
    $('output').textContent = hint
  }
}

function drawSettings() {
  const muted = '#b2bfdc'
  const mint = demo[1].color
  box(0, 0, 240, 135, '#0d1325')
  box(0, 0, 240, 17, '#1e2943')
  text('НАСТРОЙКИ', 9, 12, mint, 10, 'left')
  text('Enter сохранить  Esc назад', 232, 12, muted, 10, 'right')

  fields.forEach((field, i) => {
    const y = 18 + i * 16
    const ink = overridden(i) ? muted : field.agent === 0 ? demo[0].color : mint

    if (i === setting) {
      box(0, y, 240, 16, '#253956')
      box(0, y, 3, 16, ink)
    }

    text(field.title, 10, y + 12, i === setting ? '#fff' : muted, 11, 'left')

    if (!field.choices) {
      for (let k = 0; k < 10; k++) {
        box(99 + k * 7, y + 5, 5, 6, k < shownValue(i) ? ink : '#415574')
      }
    }

    text(settingText(i), 204, y + 12, ink, 11)
  })

  box(0, 116, 240, 19, '#1e2943')
  const hint = overridden(setting) ? 'Для изменения смени профиль' :
    panel[3] === 2 ? 'Ночь · до 20% · без звука и пробуждения' :
    panel[3] ? 'Все сигналы отключены' : setting >= 4 ? '← → громкость   Пробел слушать' : '↑ ↓ параметр    ← → изменить'
  text(hint, 120, 129, muted, 10)
}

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
  gitOpen = false

  try {
    localStorage.setItem(orderKey, leftAgent ? 'codex' : 'claude')
  } catch {
    // Keep the new order for this page
  }
}

function reset() {
  otaDemo = null
  reviewDemo = null
  panel = null
  gitOpen = false
  diagnostics = false
  scenario = 0
  asleep = false
  lastInput = performance.now()
  updateScreen()
  preview = null
  sessionMenu = null
  inbox = null
  inboxRequest?.abort()
  inboxRequest = null
  inboxStatus = live ? 'Загрузка…' : ''
  inboxSignature = ''
  nextInboxPoll = 0
  notices = live ? [] : demoNotices()
  clearTimeout(wifi?.timer)
  wifi = null
  selected = leftAgent
  detail = false

  if (live) {
    pinned.fill(null)
    refresh()

    return
  }

  demoChats = sampleChats()
  agents = demoChats.map(rows => rows[0])
  report()
}

function report() {
  const agent = agents[selected]

  if (draft) {
    renderComposer()
  }

  if (preview && (preview.agent !== selected || preview.target !== agent.key || preview.revision !== agent.revision)) {
    preview = null
  }

  const blocked = asleep || !!panel || diagnostics || !!reviewDemo || !!otaDemo
  $('#scratchButton').hidden = localBridge || !!wifi || !!preview
  $('#otaButton').hidden = $('#scratchButton').hidden
  $('#otaControls').hidden = asleep || !otaDemo
  $('#bashButton').hidden = $('#scratchButton').hidden
  $('#toolButton').hidden = $('#scratchButton').hidden
  $('#macButton').hidden = $('#scratchButton').hidden
  $('#scratchControls').hidden = asleep || !reviewDemo

  for (const key of ['ArrowUp', 'ArrowDown', 'Backspace']) {
    $('#scratchControls [data-key="' + key + '"]').hidden = !reviewDemo?.chunks || !reviewDemo.page
  }

  effectsPanel.hidden = blocked || live || !!wifi || !!preview || !!inbox || !!sessionMenu
  $('#controls').hidden = blocked || !!inbox || !!sessionMenu
  $('#settingsControls').hidden = asleep || !panel
  $('#connectionControls').hidden = asleep || !diagnostics
  $('#connectionButton').hidden = !!wifi || !!preview
  $('#wakeControls').hidden = !asleep
  $('#demoAlert').hidden = live
  $('#settingsButton').hidden = !!wifi || !!preview
  $('#sleepButton').hidden = !!wifi || !!preview
  $('#sessionControls').hidden = blocked || !sessionMenu
  $('#sessionButton').hidden = !!wifi || !!preview
  $('#gitButton').hidden = !!wifi || !!preview
  $('#gitButton').setAttribute('aria-pressed', String(gitOpen))
  $('#inboxControls').hidden = blocked || !inbox
  $('#inboxButton').hidden = !!wifi
  $('#sessions').hidden = blocked || !live || !!wifi || !!inbox || !!sessionMenu
  $('#inboxButton b').textContent = unreadCount() || ''
  $('#controls [data-key="v"]').parentElement.hidden = !localBridge

  const profile = profiles[agent.name]
  const command = profile[preview?.key]
  const menu = preview && !command
  const hints = { draft: live ? 'Проверить' : 'Демо', check: 'Подтвердить', done: 'Закрыть' }
  $('#enterHint').textContent = command ? hints[preview.stage] : 'Детали'
  $('#enterHint').parentElement.hidden = !!menu
  $('#step').parentElement.hidden = !!preview && !(menu && !selected)
  $('#step').textContent = menu && !selected ? 'Страница' : live ? 'Сессия' : 'Состояние'

  for (const key of letterKeys + numberKeys) {
    const button = buttons.get(key)
    const bound = profile[key]
    button.classList.toggle('shortcut', !!preview && !!bound)
    button.classList.toggle('caution', !!preview && !!bound && needsCheck(bound))
    button.classList.toggle('chosen', preview?.key === key)
    button.title = blocked || wifi || inbox || sessionMenu ? '' : bound || ''
  }

  if (blocked) {
    $('output').dataset.status = ''
    $('output').dataset.activity = ''

    if (asleep) {
      caption.textContent = 'ЭКРАН ВЫКЛ'
      $('output').textContent = 'Любая клавиша включит экран без выполнения команды'
    } else if (diagnostics) {
      reportConnection()
      drawConnection()
    } else if (otaDemo) {
      reportOta()
      drawOta()
    } else if (reviewDemo) {
      const { read, page, result } = reviewDemo
      caption.textContent = 'FN+A · ДЕМО'
      $('output').textContent = reviewDemo.chunks
        ? 'Демо без вызова инструментов. ← → страницы, ↑ ↓ части, Del возвращает к сводке'
        : 'Учебный пример. Решение не отправляется, файлы не удаляются'
      $('#scratchControls [data-key="y"]').disabled = !!result || !!page || !read
      $('#scratchControls [data-key="n"]').disabled = !!result || !!page
      $('#scratchControls [data-key="Enter"]').disabled = !!result
      drawReviewDemo()
    } else {
      reportSettings()
      drawSettings()
    }

    return
  }

  if (sessionMenu) {
    reportSessionMenu()
    draw()

    return
  }

  if (inbox) {
    reportInbox()
    draw()

    return
  }

  if (!effectsPanel.hidden) {
    Array.from(effectsPanel.children).forEach((button, index) => {
      button.setAttribute('aria-pressed', String(agent.state === index + 9))
    })
  }

  if (wifi) {
    caption.textContent = 'WI-FI · ДЕМО'
    $('output').dataset.status = ''
    $('output').dataset.activity = ''
    $('output').textContent = 'Тестовое меню Wi-Fi · вымышленные сети · не вводи настоящий пароль'
    draw()

    return
  }

  caption.textContent = live ? (lists.every(Boolean) ? 'LIVE' : lists.some(Boolean) ? 'ЧАСТИЧНО' : 'НЕТ СВЯЗИ') : 'ДЕМО'

  if (live) {
    showPicker()
  }

  if (preview) {
    $('output').dataset.status = ''
    $('output').dataset.activity = ''
    const target = agent.name + ' · ' + (agent.sessionName || agent.project)
    $('output').textContent = command
      ? target + ' · ' + command + (live ? ' · Черновик' : preview.stage === 'done' ? ' · Ничего не отправлено' : ' · Только демо')
      : target + ' · Выбери клавишу' + (selected ? '' : ' · Пробел меняет страницу')
    draw()

    return
  }

  if (gitOpen) {
    const output = $('output')
    const summary = gitSummary(agent)
    output.dataset.status = 'git'
    output.dataset.activity = ''

    if (output.textContent !== summary) {
      output.textContent = summary
    }

    draw()

    return
  }

  $('output').dataset.status = agent.status || ''
  $('output').dataset.activity = agent.activity || ''
  $('output').textContent = !live && agent.state === 2 && !agent.macPrompt
    ? agent.name + ' · Запустить тесты?  Y — да, N — нет'
    : [agent.name, agent.sessionName, agent.project, agent.activity && agent.label !== displayState(agent) && agent.label,
      displayState(agent), !live && contextInfo(agent.context)].filter(Boolean).join(' · ')
  draw()
}

function change(state) {
  const agent = agents[selected]
  agent.macPrompt = null

  if (!live && agent.state !== state && (state === 2 || state === 3)) {
    alertAgent(selected)
    notices.unshift({
      agent: selected, project: agent.project, time: Date.now(), question: state === 2,
      title: actions[state], body: state === 2
        ? 'Изменения готовы. Запустить тесты сейчас или сначала показать тебе список изменённых файлов?'
        : 'Работа завершена. Могу показать, какие файлы изменились и что стоит проверить вручную.'
    })
    notices.length = Math.min(notices.length, 20)
  }

  if (selected && demoTurnRunning(agent.state) !== demoTurnRunning(state)) {
    if (demoTurnRunning(state)) {
      agent.since = Date.now()
    } else {
      agent.durationMs = Date.now() - agent.since
    }
  }

  agent.state = state
}

let notices = []
let inbox = null
let inboxRequest = null
let inboxStatus = ''
let inboxSignature = ''
let nextInboxPoll = 0

function mergeNotices(items) {
  const focused = notices[inbox?.index]
  const history = new Map(notices.map(item => [item.id, item]))

  for (const item of items) {
    const preview = Array.from(item.body.replace(/\s+/g, ' '))
    const title = preview.length > 84 ? preview.slice(0, 83).join('') + '…' : preview.join('')
    history.set(item.id, { ...item, title, read: history.get(item.id)?.read ?? false })
  }

  notices = [...history.values()].sort((a, b) => b.time - a.time).slice(0, 20)

  if (focused) {
    const index = notices.findIndex(item => item.id === focused.id)
    inbox.index = index < 0 ? notices.length - 1 : index

    // Keep the page and its original recipient together while the user reads
    if (index < 0 || inbox.pages) {
      notices[inbox.index] = focused
    }
  }
}

async function syncInbox() {
  if (inboxRequest) {
    return
  }

  const signature = JSON.stringify(lists.map(list => list?.map(row => [row.key, row.revision, row.status])))

  if (signature === inboxSignature && performance.now() < nextInboxPoll) {
    return
  }

  const controller = new AbortController()
  inboxRequest = controller

  try {
    const response = await fetch('/inbox', {
      headers: { 'X-AgentDeck': '1' },
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6000)])
    })

    if (!response.ok) {
      throw new Error()
    }

    const { items, partial } = await response.json()

    if (controller.signal.aborted) {
      return
    }

    mergeNotices(items)
    inboxStatus = partial ? 'Частично' : ''
    inboxSignature = signature
    nextInboxPoll = performance.now() + 6000
  } catch {
    if (controller.signal.aborted) {
      return
    }

    inboxStatus = 'Нет связи'
    inboxSignature = ''
  }

  inboxRequest = null
  report()
}

function canReply(item) {
  return !!item && (!live || !!item.revision && lists[item.agent]?.some(row =>
    row.key === item.key && row.revision === item.revision && row.canSend))
}

function demoNotices() {
  const now = Date.now()

  return [
    {
      agent: 1, project: 'AgentDeck', time: now - 60000, title: 'Сборка v2 готова',
      body: 'Собрал прошивку со звуками. Codex подаёт один сигнал, Claude — два тихих.\n\nПроверил 40 сессий. Сигналы двух агентов звучат по очереди.\n\nОсталось послушать динамик ADV и проверить, что сигнал не попадает в запись голоса.'
    },
    {
      agent: 0, project: 'Player', time: now - 240000, title: 'Как поступить с паузой?', question: true,
      body: 'После паузы оставить кнопки плеера на экране или скрыть их через три секунды?'
    },
    {
      agent: 1, project: 'Web', time: now - 480000, title: 'Проверил мобильную версию',
      body: 'На узком экране длинное название проекта перекрывало время. Исправил перенос и проверил оба варианта ориентации экрана.'
    },
    {
      agent: 0, project: 'Player', time: now - 840000, title: 'Тесты плеера прошли', read: true,
      body: 'Проверил паузу, перемотку и возобновление просмотра. Все 12 тестов прошли.'
    }
  ]
}

function unreadCount() {
  return notices.filter(item => !item.read).length
}

function firstVisible() {
  return Math.max(0, inbox.index - 2)
}

function messagePages(body) {
  const lines = []
  ctx.font = 'bold 11px monospace'

  for (const paragraph of body.split('\n')) {
    let line = ''

    for (const char of paragraph) {
      if (line && ctx.measureText(line + char).width > 218) {
        const split = char === ' ' ? -1 : line.lastIndexOf(' ')
        lines.push(split > 0 ? line.slice(0, split) : line)
        line = split > 0 ? line.slice(split + 1) : ''

        if (char === ' ') {
          continue
        }
      }

      line += char
    }

    lines.push(line)
  }

  const pages = []

  while (lines.length) {
    pages.push(lines.splice(0, 7))

    if (lines[0] === '') {
      lines.shift()
    }
  }

  return pages
}

function inboxKey(key) {
  if (!inbox) {
    preview = null
    const index = notices.findIndex(item => !item.read)
    inbox = { index: Math.max(0, index), pages: null, page: 0 }
  } else if (key === 'i') {
    inbox = null
  } else if (key === 'Escape' || key === 'Backspace') {
    if (inbox.pages) {
      inbox.pages = null
    } else {
      inbox = null
    }
  } else if (!notices.length) {
    return
  } else if (key === 'Enter' && !inbox.pages) {
    const item = notices[inbox.index]
    item.read = true
    inbox.pages = messagePages(item.body)
    inbox.page = 0
  } else if (key === 'e' && inbox.pages) {
    const item = notices[inbox.index]

    if (canReply(item)) {
      openComposer('', { ...demo[item.agent], ...item, sessionName: item.sessionName || item.title })
    }

    return
  } else {
    const back = key === ';' || key === ','
    const next = key === '.' || key === '/' || key === ' ' || key === 'Enter'

    if (!back && !next) {
      return
    }

    const field = inbox.pages ? 'page' : 'index'
    const count = (inbox.pages || notices).length

    if (key === 'Enter' && inbox.page === count - 1) {
      inbox.pages = null
    } else {
      inbox[field] = Math.max(0, Math.min(count - 1, inbox[field] + (back ? -1 : 1)))
    }
  }

  report()
}

function reportInbox() {
  const item = notices[inbox.index]
  const reading = !!inbox.pages
  const up = $('#inboxControls [data-key="ArrowUp"]')
  const down = $('#inboxControls [data-key="ArrowDown"]')
  up.textContent = reading ? '←' : '↑'
  down.textContent = reading ? '→' : '↓'
  up.setAttribute('aria-label', reading ? 'Предыдущая страница' : 'Предыдущее сообщение')
  down.setAttribute('aria-label', reading ? 'Следующая страница' : 'Следующее сообщение')
  up.disabled = reading ? inbox.page === 0 : inbox.index === 0
  down.disabled = !item || (reading ? inbox.page === inbox.pages.length - 1 : inbox.index === notices.length - 1)
  $('#inboxControls [data-key="Enter"]').hidden = reading || !item
  $('#inboxControls [data-key="e"]').hidden = !reading
  $('#inboxControls [data-key="e"]').disabled = !canReply(item)
  $('#inboxControls [data-key="Escape"]').textContent = reading ? 'К списку' : 'Закрыть'
  caption.textContent = 'ВХОДЯЩИЕ · ' + (live ? inboxStatus || 'LIVE' : 'ДЕМО')
  const output = $('output')
  output.dataset.status = ''
  output.dataset.activity = ''
  const summary = reading && live ? 'Стр. ' + (inbox.page + 1) + '/' + inbox.pages.length : item?.title
  const label = item ? [demo[item.agent].name, item.project, item.sessionName, summary].filter(Boolean).join(' · ')
    : inboxStatus || 'Пока нет ответов'
  const hint = reading && !canReply(item) ? ' · Только чтение. Ответь в исходном чате' : ''
  const page = reading ? ' · ' + inbox.pages[inbox.page].join(' ') : ''

  if (output.textContent === label + hint + page) {
    return
  }

  output.textContent = label + hint

  if (reading) {
    const body = document.createElement('span')
    body.className = 'sr-only'
    body.textContent = page
    output.append(body)
  }
}

function fitLabel(value, width, size = 10) {
  ctx.font = 'bold ' + size + 'px monospace'
  let line = ''

  for (const char of value) {
    if (ctx.measureText(line + char + '…').width > width) {
      return line + '…'
    }

    line += char
  }

  return line
}

function drawInbox() {
  box(0, 0, 240, 135, '#0d1325')
  box(0, 0, 240, 19, '#1e2943')
  box(0, 117, 240, 18, '#1e2943')
  const muted = '#b2c0df'

  if (inbox.pages) {
    const item = notices[inbox.index]
    const agent = demo[item.agent]
    text(fitLabel('‹ ' + agent.name + ' / ' + item.project, 168, 11), 6, 13, agent.color, 11, 'left')
    text((inbox.page + 1) + '/' + inbox.pages.length, 232, 13, muted, 10, 'right')

    for (const [index, line] of inbox.pages[inbox.page].entries()) {
      text(line, 8, 31 + index * 13, '#f2f5ff', 11, 'left')
    }

    const action = canReply(item) ? 'E ответить' : 'Только чтение'
    text('ESC список   ' + action + (inbox.pages.length > 1 ? '   ← →' : ''), 120, 130, muted)

    return
  }

  const unread = unreadCount()
  text('‹ Входящие', 6, 13, '#fff', 11, 'left')

  if (!notices.length) {
    text(inboxStatus || 'Пока нет ответов', 120, 70, muted, 11)
    text('Esc выход', 120, 130, muted)

    return
  }

  text(unread ? 'Новых ' + unread : 'Прочитано', 117, 13, '#83f6cd')
  text((inbox.index + 1) + '/' + notices.length, 232, 13, muted, 10, 'right')
  const first = firstVisible()

  for (const [row, item] of notices.slice(first, first + 3).entries()) {
    const y = 20 + row * 32
    const active = first + row === inbox.index
    const agent = demo[item.agent]
    const minutes = Math.max(0, Math.floor((Date.now() - item.time) / 60000))
    const age = minutes >= 1440 ? Math.floor(minutes / 1440) + ' д'
      : minutes >= 60 ? Math.floor(minutes / 60) + ' ч' : minutes ? minutes + ' мин' : 'сейчас'

    if (active) {
      box(0, y, 240, 31, '#293859')
      box(0, y, 3, 31, agent.color)
    }

    if (!item.read) {
      box(9, y + 7, 5, 5, agent.color)
    }

    text(agent.name, 21, y + 12, agent.color, 10, 'left')
    text(fitLabel(item.project, item.question ? 60 : 115), 67, y + 12, muted, 10, 'left')

    if (item.question) {
      text('ВОПРОС', 150, y + 12, '#ffe574', 9)
    }

    text(age, 233, y + 12, muted, 9, 'right')
    text(fitLabel(item.title, 213, 11), 21, y + 26, item.read ? muted : '#fff', 11, 'left')
  }

  text('↑↓ выбор   Enter читать   Esc выход', 120, 130, muted)
}

const nearby = ['Studio', 'Workshop', 'Guest', 'Pixel Lab', 'Garden', 'Pocket']
const saved = new Set(['Studio'])
let connected = 'Studio'
let wifi = null

function wifiRows() {
  return wifi.savedOnly ? [...saved] : nearby
}

function wifiScreen(page) {
  clearTimeout(wifi?.timer)

  if (!page) {
    wifi = null
  } else {
    wifi = { ...wifi, page, error: '', length: 0 }

    if (page === 'scan') {
      wifi.index = 0
      wifi.savedOnly = false
      wifi.timer = setTimeout(() => wifiScreen('list'), 700)
    } else if (page === 'join') {
      wifi.timer = setTimeout(() => {
        connected = wifi.name

        if (!wifi.open) {
          saved.add(connected)
        }

        wifiScreen('done')
      }, 900)
    } else if (page === 'done') {
      wifi.timer = setTimeout(() => wifiScreen(null), 2000)
    }
  }

  report()
}

function wifiPress(key) {
  const rows = wifiRows()
  const page = wifi.page

  if (key === 'Escape') {
    wifiScreen(['manual', 'password', 'open', 'forget'].includes(page) ? 'list' : null)

    return
  }

  if (page === 'list') {
    if (key === 'r') {
      wifiScreen('scan')
    } else if (key === 's') {
      wifi.savedOnly = true
      wifi.index = 0
    } else if (key === 'm') {
      wifi.name = ''
      wifi.manual = true
      wifi.open = false
      wifiScreen('manual')
    } else if (rows.length && (key === ';' || key === '.')) {
      wifi.index = (wifi.index + (key === ';' ? -1 : 1) + rows.length) % rows.length
    } else if (rows.length && ['Enter', 'e', 'f'].includes(key)) {
      wifi.name = rows[wifi.index]
      wifi.manual = false
      wifi.open = wifi.name === 'Guest'

      if (key === 'f') {
        if (saved.has(wifi.name)) {
          wifiScreen('forget')
        }
      } else {
        wifiScreen(wifi.open ? 'open' : saved.has(wifi.name) && key !== 'e' ? 'join' : 'password')
      }
    }
  } else if (page === 'manual' || page === 'password') {
    wifi.error = ''

    if (key === 'Enter') {
      if (page === 'manual' && wifi.name) {
        wifiScreen('password')
      } else if (page === 'password') {
        if (wifi.manual && !wifi.length) {
          wifi.open = true
          wifiScreen('open')
        } else if (wifi.length < 8) {
          wifi.error = 'Minimum 8 characters'
        } else if (!saved.has(wifi.name) && saved.size >= 5) {
          wifi.error = 'Full - Esc, S, F to forget'
        } else {
          wifiScreen('join')
        }
      }
    } else if (key === 'Backspace') {
      if (page === 'manual') {
        wifi.name = wifi.name.slice(0, -1)
      } else {
        wifi.length = Math.max(0, wifi.length - 1)
      }
    } else if (/^[ -~]$/.test(key)) {
      if (page === 'manual') {
        wifi.name = (wifi.name + key).slice(0, 32)
      } else {
        wifi.length = Math.min(63, wifi.length + 1)
      }
    }
  } else if (page === 'open' && key === 'Enter') {
    wifiScreen('join')
  } else if (page === 'forget' && key === 'Enter') {
    saved.delete(wifi.name)

    if (connected === wifi.name) {
      connected = ''
    }

    wifi.savedOnly = true
    wifi.index = 0
    wifiScreen('list')
  } else if (page === 'done') {
    wifiScreen(null)
  }

  report()
}

function drawWifi() {
  const mint = '#64ffcf'
  const muted = '#b4b7e0'
  const page = wifi.page
  let hint = 'Esc: back'
  box(0, 0, 240, 135, '#101630')
  box(0, 0, 240, 17, '#0c1124')
  text('WI-FI', 22, 12, mint)
  text('DEMO', 218, 12, '#ffe574')
  box(0, 114, 240, 21, '#222b46')

  if (page === 'scan') {
    text('Scanning 2.4 GHz…', 120, 67, mint)
  } else if (page === 'list') {
    const rows = wifiRows()
    const first = Math.max(0, Math.min(wifi.index - 1, rows.length - 4))
    text(wifi.savedOnly ? 'SAVED NETWORKS' : 'NEARBY  2.4 GHz', 120, 12)
    text('R: scan   S: saved   M: manual', 120, 108, muted)

    if (!rows.length) {
      text('No saved networks', 120, 64, muted)
    }

    rows.slice(first, first + 4).forEach((name, i) => {
      const y = 34 + 18 * i
      const active = wifi.index === first + i

      if (active) {
        box(4, y - 11, 232, 16, '#324478')
        text('▶', 12, y, mint)
      }

      text(name.length > 23 ? name.slice(0, 22) + '…' : name, 21, y, '#fff', 10, 'left')
      text(connected === name ? 'ON' : saved.has(name) ? 'SAVED' : name === 'Guest' ? 'OPEN' : 'LOCK',
        181, y, saved.has(name) || connected === name ? mint : muted)

      if (!wifi.savedOnly) {
        for (let j = 0; j < 4; j++) {
          box(208 + j * 6, y - 2 - j * 2, 4, 2 + j * 2, j < 4 - Math.floor((first + i) / 2) ? mint : '#44496e')
        }
      }
    })
    hint = '↑↓  Enter   E: edit   F: forget   Esc'
  } else {
    text(page === 'manual' ? 'Wi-Fi name' : wifi.name, 120, 38, mint)

    if (page === 'password' || page === 'manual') {
      box(9, 49, 222, 23, '#29416b')
      text((page === 'manual' ? wifi.name : '*'.repeat(Math.min(wifi.length, 32))) + '_', 120, 64)
      text(wifi.error || (page === 'manual' ? 'Enter hidden SSID' : 'Demo only: type any 8+ characters'), 120, 94, '#ffe574')
      hint = 'Enter: next   Del: erase   Esc: back'
    } else {
      const labels = { join: 'Connecting…', done: wifi.open ? 'Connected once' : 'Connected and saved',
        forget: 'Forget this network?', open: 'Open network - join once?' }
      text(labels[page], 120, 76)

      if (page === 'open' || page === 'forget') {
        hint = 'Enter: confirm   Esc: cancel'
      }
    }
  }

  text(hint, 120, 128, muted, 9)
}

// Offline example only, with no identifiers or tickets from the live queue
function invocationDemo(tool) {
  const header = ['session "Example"', 'cwd "/demo"']
  let summary, body

  if (tool) {
    const name = 'tool "Write"'
    const input = { file_path: '/demo/report.md', content: 'Example report\n' +
      Array.from({ length: 600 }, (_, i) => 'Sample item ' + (i + 1)).join('\n') }
    const args = 'input ' + JSON.stringify(input)
    summary = [name, ...header, ...(args.slice(0, 187) + '...').match(/.{1,38}/g)]
    body = ['action "tool"', name, ...header, args].join('\n')
  } else {
    const files = Array.from({ length: 660 }, (_, i) => 'src/module-' + String(i + 1).padStart(4, '0') + '/app.js')
    const command = 'git diff --stat -- ' + files.join(' ')
    summary = [...header, ...('command "' + command.slice(0, 215) + '...').match(/.{1,38}/g)]
    body = ['action "bash"', ...header, 'command ' + JSON.stringify(command)].join('\n')
  }

  const chunks = body.match(/[\s\S]{1,9120}/g).map(chunk => {
    const lines = chunk.split('\n').flatMap(line => line.match(/.{1,38}/g) || [''])

    return Array.from({ length: Math.ceil(lines.length / 8) }, (_, i) => lines.slice(i * 8, i * 8 + 8))
  })

  return { page: 0, index: 0, read: true, result: '', chunks, tool, summary }
}

function drawInvocationDemo() {
  const { index, page, chunks, result, tool, summary } = reviewDemo
  const title = (tool ? 'DEMO / Tool  ' : 'DEMO / Bash  ') + (index + 1) + '/' + chunks.length
  const lines = result ? [result, tool ? 'No file written' : 'No command executed'] :
    page ? chunks[index][page - 1] : summary
  box(0, 0, 240, 135, '#0b243d')
  box(0, 0, 240, 20, page ? '#185c96' : '#9a2538')
  text(title, 7, 14, '#fff', 10, 'left')
  text(result ? 'Result' : page ? page + '/' + chunks[index].length : 'Brief', 230, 14, '#fff', 10, 'right')
  lines.forEach((line, i) => {
    const highlight = !result && (tool ? line.startsWith('tool "') : index || page > 1 || i >= (page ? 3 : 2))
    text(line, 5, 31 + i * 11, highlight ? '#ffdf85' : '#fff', 10, 'left')
  })
  box(0, 117, 240, 18, '#214466')
  const hint = page ? 'Del brief  < > page  Up/Down part' : 'Y run once   N deny   Enter details'
  text(result ? 'Esc  Exit demo' : hint, 120, 130, '#fff')
}

function invocationDemoKey(key) {
  const d = reviewDemo
  const last = d.chunks[d.index].length

  if (!d.page) {
    if (key === 'Enter' || key === 'Backspace' || key === ',') {
      d.page = 1
    } else if (key === 'n' || key === 'y') {
      d.result = key === 'n' ? 'Declined' : 'Allowed once'
    }
  } else if (key === 'Backspace') {
    d.index = d.page = 0
  } else if (key === ',' && d.page === 1 && d.index) {
    d.page = d.chunks[--d.index].length
  } else if (key === ',') {
    d.page--
  } else if (key === ';' && d.index) {
    d.index--
    d.page = 1
  } else if (key === '.' && d.index + 1 < d.chunks.length) {
    d.index++
    d.page = 1
  } else if (key === 'Enter' || key === '/') {
    if (d.page < last) {
      d.page++
    } else if (d.index + 1 < d.chunks.length) {
      d.index++
      d.page = 1
    } else if (key === 'Enter') {
      d.index = d.page = 0
    }
  }
}

function drawReviewDemo() {
  if (reviewDemo.chunks) {
    return drawInvocationDemo()
  }

  const { page, read, result } = reviewDemo
  const agent = agents[selected].name
  const summary = ['session  Example', 'agent  ' + agent, 'path  /tmp/agentdeck-scratch-demo',
    'files  62620', 'links  179', 'bytes  1572864002', 'changesCount  2']
  const details = [
    ['action  delete', 'target  scratch', 'agent  ' + agent, 'session  Example',
      'path  /tmp/agentdeck-scratch-demo', 'cwd  /demo/project', 'files  62620', 'links  179'],
    ['bytes  1572864002', 'directories  7201', 'dependencies  62500', 'artifacts  297',
      'changes  2', 'modified  src/view.js', 'untracked  notes.txt', 'Links will not be followed']
  ]
  box(0, 0, 240, 135, '#0b243d')
  box(0, 0, 240, 20, page ? '#185c96' : '#9a2538')
  text('DEMO  /  Delete scratch', 7, 14, '#fff', 10, 'left')
  text(result ? 'Result' : page ? page + '/2' : 'Brief', 230, 14, '#fff', 10, 'right')
  const lines = result ? [result, 'No files removed'] : page ? details[page - 1] : summary

  lines.forEach((line, index) => {
    text(line, 8, 33 + index * 11, index === 2 ? '#87eaff' : '#fff', 10, 'left')
  })

  box(0, 117, 240, 18, '#214466')
  const buttons = read ? 'Y delete   N deny   Enter details' : 'Read first   N deny   Enter details'
  text(result ? 'Esc  Exit demo' : page ? 'Enter next    Esc exit' : buttons, 120, 130, '#ffdf85')
}

function reviewKey(key) {
  if (key === 'Escape') {
    reviewDemo = null
  } else if (!reviewDemo) {
    reviewDemo = key === 'scratch' ? { page: 0, read: false, result: '' } : invocationDemo(key === 'tool')
  } else if (reviewDemo.chunks && !reviewDemo.result) {
    invocationDemoKey(key)
  } else if (!reviewDemo.result) {
    if (key === 'Enter' || (key === '/' && reviewDemo.page === 1)) {
      reviewDemo.page = (reviewDemo.page + 1) % 3
      reviewDemo.read ||= !reviewDemo.page
    } else if (key === ',' && reviewDemo.page) {
      reviewDemo.page--
    } else if (!reviewDemo.page && (key === 'n' || (key === 'y' && reviewDemo.read))) {
      reviewDemo.result = key === 'n' ? 'Declined' : 'Approved - verify before use'
    }
  }

  report()
}

// Fictional builds in the offline simulator only. Each step advances locally
const otaCases = [
  ['update', 'Обновление', 'Проверь копию утилиты на microSD. После двух перезагрузок она вернётся в A'],
  ['setup', 'Первый перенос', 'У прежней сборки B статус Undefined. Обе подписи проверены, A прошёл самопроверку. Enter заменит B копией A'],
  ['validate', 'После M5Launcher', 'У B состояние Undefined. ADV сверит разметку и подпись перед подтверждением B'],
  ['resume', 'Возврат утилиты', 'После паузы исходная карта снова на месте. Утилита вернётся в A без перезагрузки'],
  ['blocked', 'Неизвестный A', 'Содержимое A не удалось проверить. Установка заблокирована'],
  ['recover', 'Завершение переноса', 'Обе подписи проверены, B прошёл самопроверку. Enter закроет журнал. A останется резервной копией'],
  ['space', 'Мало места в NVS', 'В памяти настроек мало места для журнала. Обновление приостановлено, оба образа сохранены']
]

function otaKey(key) {
  if (!otaDemo) {
    otaDemo = { index: 0, page: 'update', details: false, checks: false, restore: false }
    report()

    return
  }

  const demo = otaDemo
  const page = demo.page
  const first = otaCases[demo.index][0] === page

  if (demo.details) {
    if (key === 'd' || key === 'Escape') {
      demo.details = false
      demo.checks = false
    } else if (key === 'r' || key === ',' || key === '/') {
      if (key !== 'r') {
        demo.checks = !demo.checks
      }

      demo.checkedAt = performance.now()
    }
  } else if (key === 'Escape') {
    if (page === 'archive' || page === 'confirm') {
      demo.page = page === 'confirm' ? 'archive' : 'update'
      demo.restore = false
    } else {
      otaDemo = null
    }
  } else if (first && [',', '/'].includes(key)) {
    demo.index = (demo.index + (key === '/' ? 1 : -1) + otaCases.length) % otaCases.length
    demo.page = otaCases[demo.index][0]
  } else if ((first || (page === 'done' && !demo.restore)) && key === 'd') {
    demo.details = true
  } else if (page === 'update' && key === 'r') {
    demo.page = 'archive'
  } else if (page === 'archive' && key === 'Enter') {
    demo.page = 'confirm'
    demo.deadline = performance.now() + 30000
  } else if (page === 'confirm' && key === 'y') {
    demo.restore = performance.now() < demo.deadline
    demo.page = demo.restore ? 'download' : 'expired'
  } else if (first && key === 'Enter') {
    const start = { update: 'download', setup: 'copy', validate: 'valid', resume: 'utility', recover: 'finished' }
    demo.page = start[page] || page
  } else if (key === ' ') {
    const next = { download: 'testA', testA: 'copy', copy: 'testB',
      testB: demo.index === 1 ? 'reserve' : 'utility', utility: 'done' }
    demo.page = next[page] || page
  }

  report()
}

function reportOta() {
  const { index, page, details } = otaDemo
  const [start, name, note] = otaCases[index]
  const first = page === start && !details
  const steps = ['download', 'testA', 'copy', 'testB', 'utility']
  const button = key => $('#otaControls [data-key="' + key + '"]')
  caption.textContent = 'OTA · ДЕМО'
  $('#otaControls div').hidden = !first && !details
  const section = otaDemo.checks ? '2/2 · Проверки' : '1/2 · Разделы'
  $('#otaCase').textContent = details ? section : (index + 1) + '/' + otaCases.length + ' · ' + name
  button('ArrowLeft').setAttribute('aria-label', details ? 'Предыдущая страница OTA' : 'Предыдущий пример OTA')
  button('ArrowRight').setAttribute('aria-label', details ? 'Следующая страница OTA' : 'Следующий пример OTA')
  button('r').hidden = !details && (!first || page !== 'update')
  button('r').textContent = details ? 'R · Обновить' : 'R · Архив'
  button('d').hidden = !first && (page !== 'done' || otaDemo.restore)
  button('Enter').hidden = !((first && !['blocked', 'space'].includes(page)) || page === 'archive')
  const actions = { update: 'Установить', setup: 'Копировать', resume: 'Продолжить', archive: 'Сверить', recover: 'Завершить' }
  button('Enter').textContent = 'Enter · ' + (actions[page] || 'Проверить')
  button('y').hidden = page !== 'confirm'
  button(' ').hidden = !steps.includes(page)

  const tips = {
    archive: 'В примере доступна одна совместимая сборка. Enter открывает проверку перед записью',
    confirm: 'Y запускает демонстрацию восстановления из архива. Esc возвращает к списку',
    expired: 'Время подтверждения истекло. Закрой демо и выбери сборку заново',
    reserve: 'Теперь в B работает новая версия. В A осталась её проверенная копия',
    valid: 'Разметка и образ подтверждены. Повторно открой U перед следующим обновлением',
    finished: 'Журнал закрыт. AgentDeck остаётся в B, резервная версия в A и настройки сохранены',
    done: otaDemo.restore ? 'Архивная версия работает в B. Утилита восстановлена в A' :
      'AgentDeck работает в B. Сверь SHA256 на экране с утилитой в A. D открывает повторную проверку'
  }
  const info = otaDemo.checks ? 'Запас NVS для нового цикла указан в записях. R повторяет проверку' :
    'Стрелки открывают проверку раздела A, журнала и свободного места в NVS'
  const hint = details ? info + '. D или Esc для возврата' : first ? note :
    tips[page] || 'Пробел показывает следующий этап. На ADV цикл продвигается автоматически'
  $('output').textContent = 'Демо без записи на плату. ' + hint
}

function drawOta() {
  const { page, details, index, restore, deadline } = otaDemo
  const aqua = '#68efd5', gold = '#ffdb71', gray = '#acb9d8'
  const active = index === 1 ? 'A' : 'B'
  const current = index === 0 || index === 3 ? 'v1.33' : 'v1.30'
  const target = restore ? 'v1.30' : index === 0 ? 'v1.34' : current
  const name = 'SlotCheck.bin'
  const fingerprint = '0a1b2c3d4e5f'
  const panel = page === 'confirm' ? '#901e32' : '#243c55'
  const render = (title, keys, ...rows) => {
    box(0, 16, 240, 16, panel)
    box(0, 115, 240, 20, panel)
    text(title, 120, 28)
    text(keys, 120, 129)

    for (const [value, y, color] of rows) {
      text(value, 120, y + 8, color)
    }
  }

  box(0, 0, 240, 135, '#101426')
  text('AGENT DECK', 38, 12)
  text('DEMO', 121, 12, aqua)
  text('WAIT 0', 170, 12, gray)
  text('87%', 224, 12, aqua)

  if (details && otaDemo.checks) {
    const [slot, backup, journal, usable, issue] = {
      update: [name, 'microSD verified', 'Idle', 69],
      done: [name, 'microSD verified', 'Idle', 69],
      setup: ['v1.30 (unverified)', 'Backup not verified', 'Idle', 50, 'Need confirmed B'],
      validate: ['Empty', 'No microSD needed', 'Idle', 49, 'Need confirmed B'],
      resume: ['v1.30 (unverified)', 'Backup not verified', 'Testing B', 24, 'Finish current cycle first'],
      blocked: ['Unknown image', 'Backup not verified', 'Idle', 48, 'Cannot verify A'],
      recover: ['v1.29 (unverified)', 'Backup not verified', 'Writing B', 30, 'Finish current cycle first'],
      space: ['AgentDeck v1.30', 'No microSD needed', 'Idle', 40, 'NVS space low']
    }[page]
    const delta = usable - 45
    const color = delta >= 0 ? aqua : gold
    const stale = performance.now() - otaDemo.checkedAt >= 30000
    const copy = slot === name && !stale ? backup + '  SHA256 ' + fingerprint : backup
    render('OTA CHECKS   2/2', '<> slots   R refresh   D/Esc back',
      ['A  ' + slot, 36], [copy, 49, gray], ['Journal  ' + journal, 62],
      ['NVS usable ' + usable + ' / need 45', 75, color],
      [delta >= 0 ? 'New cycle margin +' + delta : 'New cycle short by ' + -delta, 88, color],
      [issue || (stale ? 'R to recheck' : 'Precheck passed'), 101, issue || stale ? gold : aqua])
  } else if (details) {
    render('OTA PARTITIONS   ' + (page === 'done' ? target : current) + '   1/2', '<> checks   R refresh   D/Esc back',
      ['Run ' + active + '   Boot ' + active + '   Target ' + (active === 'B' ? 'A' : 'B'), 36],
      ['A    0x270000      1536 KiB', 49], ['B    0x530000      1536 KiB', 62],
      ['OTA state   ' + (page === 'validate' ? 'Undefined' : 'Valid'), 75, gray],
      ['Layout OK', 88, aqua], ['Self-test passed', 101, aqua])
  } else if (page === 'archive') {
    render('OTA ARCHIVE   1/1', 'Enter review    Esc back', [current + ' -> v1.30   B > A > B', 39],
      ['Tested   2026-12-30   1376 KiB', 55, aqua], ['SHA256   123456abcdef', 70, gray],
      ['Up/Down select    R reload', 92, aqua])
  } else if (page === 'update' || page === 'confirm') {
    const confirm = page === 'confirm'
    const seconds = Math.max(0, Math.ceil((deadline - performance.now()) / 1000))
    render(confirm ? 'RESTORE OLDER FIRMWARE?' : 'OTA UPDATE',
      confirm ? 'Y restore    Esc cancel' : 'Enter install  R archive  D info  Esc',
      [current + ' -> ' + (confirm ? 'v1.30' : target) + '   B > A > B', 37],
      ['A  ' + name, 52, aqua], ['microSD verified - restore to A', 65, aqua],
      ['2 restarts   2 x 60 s self-test', 81],
      [confirm ? 'Replace B   Confirm in ' + seconds + ' s' : 'Replace B   Keep power on', 98, gold])
  } else if (page === 'setup') {
    render('FINISH OTA SETUP', 'Enter copy    D info    Esc back', ['B  v1.26 -> v1.30', 38],
      ['A verified   Self-test passed', 54, aqua], ['B Undefined   Copy A over B', 70, gold],
      ['1 restart   60 s self-test', 85], ['Keep power on', 100, gold])
  } else if (page === 'recover') {
    render('FINISH RECOVERY', 'Enter finish    D info    Esc back', ['B  v1.30   Self-test passed', 39, aqua],
      ['Keep A  v1.29 as backup', 55], ['Close OTA journal only', 72, gold], ['No image write or restart', 94, aqua])
  } else if (page === 'validate') {
    render('RECHECK BOOT B', 'Enter verify    D info    Esc back', ['B  ' + current + '   Undefined', 39, gold],
      ['Check layout and signed image', 57], ['Mark B valid only on match', 73, aqua],
      ['No image write or restart', 94, aqua])
  } else if (page === 'resume') {
    render('RESUME OTA', 'Enter resume    D info    Esc back', ['Running B   ' + current, 38, aqua],
      ['Restore utility to A', 54], [name, 69, aqua], ['microSD copy verified', 83, aqua], ['No restart', 99, gold])
  } else if (page === 'download' || page === 'copy') {
    render('AGENTDECK  OTA', 'Keep power on', [page === 'copy' ? 'Copying A to B' : 'Downloading to A', 49, aqua],
      ['65%', 92])
    box(20, 74, 200, 6, '#354257')
    box(20, 74, 130, 6, aqua)
  } else if (page === 'testA' || page === 'testB') {
    render('AGENTDECK  OTA', 'Keep power on', [target + '   Run ' + page.slice(-1), 41, aqua],
      ['Finish self-test first', 63], ['Self-test   60 s', 86, gold])
  } else if (page === 'utility') {
    render('AGENTDECK  OTA', 'Keep power on', ['Restoring utility to A', 49, aqua], [name, 72],
      ['B remains active', 94, aqua])
  } else {
    const results = { expired: 'Restore expired', valid: 'B validated - reopen OTA', blocked: 'Unknown A - kept intact',
      finished: 'Setup complete - A retained', space: 'NVS space low - OTA paused',
      reserve: 'B valid - reserve in A', done: 'B valid - utility ready' }
    const proof = page === 'done' && !restore ? [['A  ' + name, 80, aqua], ['SHA256  ' + fingerprint, 96, aqua]] : []
    render('AGENTDECK  OTA', proof.length || ['blocked', 'space'].includes(page) ? 'D info   Esc back' : 'Esc back',
      [(page === 'expired' ? current : target) + '   Run B', 41, aqua], [results[page], 63], ...proof)
  }
}

function press(key) {
  if (wake()) {
    return
  }

  if (otaDemo || (key === 'u' && !localBridge && !reviewDemo && !diagnostics && !panel &&
      !wifi && !inbox && !sessionMenu && !preview)) {
    otaKey(key)

    return
  }

  if (reviewDemo || (!localBridge && ['scratch', 'bash', 'tool'].includes(key) && !diagnostics && !panel &&
      !wifi && !inbox && !sessionMenu && !preview)) {
    reviewKey(key)

    return
  }

  if (diagnostics || (key === 'h' && !panel && !wifi && !inbox && !sessionMenu && !preview)) {
    connectionKey(key)

    return
  }

  if (panel || (key === 'o' && !wifi && !inbox && !sessionMenu && !preview)) {
    settingsKeypress(key)

    return
  }

  if (key === 'z' && !wifi && !inbox && !sessionMenu && !preview) {
    asleep = true
    updateScreen()
    report()

    return
  }

  if (wifi) {
    wifiPress(key)

    return
  }

  if (sessionMenu || (key === 'l' && !preview && !inbox)) {
    sessionKey(key)

    return
  }

  if (inbox || key === 'i') {
    inboxKey(key)

    return
  }

  const agent = agents[selected]
  const command = profiles[agent.name][key]

  if (!localBridge && key === 'mac' && !preview) {
    const labels = ['Mac prompt', 'Mac form', 'Mac browser']
    const row = agents[0]
    selected = 0
    gitOpen = false
    row.macPrompt = labels[(labels.indexOf(row.macPrompt) + 1) % labels.length]
    row.state = 2
    report()

    return
  }

  const testReply = !preview && !live && agent.state === 2 && !agent.macPrompt && ['y', 'n'].includes(key)

  if (key === 'e' || key === 'v') {
    openComposer()

    if (key === 'v' && localBridge) {
      startVoice()
    }

    return
  }

  if (key === 'k' || (command && !testReply)) {
    if (!live || agent.key) {
      preview = key === 'k' && preview ? null : {
        key, agent: selected, target: agent.key, revision: agent.revision, numeric: numberKeys.includes(key), stage: 'draft'
      }
      report()
    }

    return
  }

  if (preview) {
    if (key === 'Escape' || key === 'Backspace') {
      preview = preview.key === 'k' ? null : { ...preview, key: 'k', stage: 'draft' }
      report()

      return
    }

    if (preview.key === 'k' && !selected && [' ', '.', ';'].includes(key)) {
      preview.numeric = !preview.numeric
      report()

      return
    }

    if (key === 'Enter' && preview.key !== 'k') {
      const commandText = profiles[agent.name][preview.key]

      if (live) {
        openComposer(commandText)

        return
      }

      if (preview.stage === 'done') {
        preview = null
      } else {
        preview.stage = preview.stage === 'draft' && needsCheck(commandText) ? 'check' : 'done'
      }

      report()

      return
    }

    if (!['1', '2', ',', '/', 'Tab', 'w'].includes(key)) {
      return
    }

    preview = null
  }

  if (key === 'w') {
    wifiScreen('scan')

    return
  }

  const button = buttons.get(key)
  button?.classList.add('down')
  setTimeout(() => button?.classList.remove('down'), 150)
  const state = agents[selected].state

  if (key === 'Tab') {
    swapAgents()
  } else if (key === ',' || key === '/') {
    selected = 1 - selected
  } else if (key === '1' || key === '2') {
    selected = key === '1' ? leftAgent : 1 - leftAgent
  } else if (key === 'f') {
    gitOpen = !gitOpen
  } else if (key === 'Enter') {
    detail = gitOpen || !detail
    gitOpen = false
  } else if (key === 'Escape' || key === 'Backspace') {
    if (gitOpen) {
      gitOpen = false
    } else {
      detail = false
    }
  } else if (key === ';' || key === '.' || (key === ' ' && live)) {
    const list = sessionRows(selected)

    if (list?.length) {
      const current = list.findIndex(row => row.key === agent.key)
      const step = key === ';' ? -1 : 1
      selectChat(selected, list[(current + step + list.length) % list.length])

      return
    }
  } else if (key === ' ') {
    change((state + 1) % states.length)
  } else if (testReply) {
    change(key === 'y' ? 1 : 3)
  }

  report()
}

keys.forEach((key, i) => {
  const button = document.createElement('button')
  const label = labels[key] || key
  button.textContent = label.toUpperCase()

  if (key === 'Tab') {
    button.title = 'Поменять агентов местами'
  } else if (key === 'f') {
    button.title = 'Git выбранной сессии'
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
document.querySelectorAll('nav button[data-key]').forEach(button => {
  button.onclick = () => press(aliases[button.dataset.key] || button.dataset.key)
})
document.addEventListener('keydown', event => {
  if (composer.open) {
    return
  }

  if (asleep && !event.metaKey && !event.ctrlKey && !event.altKey) {
    event.preventDefault()
    wake()

    return
  }

  if (event.target === picker || event.metaKey || event.ctrlKey || event.altKey ||
      (event.key === 'Tab' && (event.shiftKey || event.target !== document.body))) {
    return
  }

  if (!wifi && event.target.matches('button:focus-visible') && [' ', 'Enter'].includes(event.key)) {
    return
  }

  const key = aliases[event.key] || (event.code.startsWith('Key') ? event.code.slice(3).toLowerCase() : event.key)

  if (wifi && ['password', 'manual'].includes(wifi.page) && event.key.length === 1) {
    event.preventDefault()
    wifiPress(event.key)

    return
  }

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
  if (wake() || reviewDemo) {
    return
  }

  if (diagnostics) {
    if (event.offsetY >= canvas.clientHeight * 116 / 135) {
      press('Escape')
    } else if (!live) {
      press(event.offsetX < canvas.clientWidth / 2 ? ',' : '/')
    }

    return
  }

  if (panel) {
    const row = Math.floor((event.offsetY * 135 / canvas.clientHeight - 18) / 16)

    if (row >= 0 && row < fields.length) {
      setting = row
      report()
    }

    return
  }

  if (sessionMenu) {
    const x = event.offsetX * canvas.width / canvas.clientWidth
    const y = event.offsetY * canvas.height / canvas.clientHeight

    if (y < 20) {
      if (x < 188) {
        press(x < 94 ? '1' : '2')
      }
    } else if (y < 116) {
      const { rows, first } = sessionView()
      const row = rows?.[first + Math.floor((y - 20) / 32)]

      if (row) {
        sessionMenu.keys[sessionMenu.agent] = row.key
        sessionMenu.start = tick
        report()
      }
    } else {
      if (x < 72 || x > 140) {
        press(x < 72 ? 'Escape' : 'Enter')
      }
    }

    return
  }

  if (inbox) {
    const x = event.offsetX * canvas.width / canvas.clientWidth
    const y = event.offsetY * canvas.height / canvas.clientHeight

    if (y < 20) {
      press('Escape')
    } else if (inbox.pages) {
      press(x < 80 ? ';' : 'Enter')
    } else if (y < 116) {
      const index = firstVisible() + Math.floor((y - 20) / 32)

      if (notices[index]) {
        inbox.index = index
        press('Enter')
      }
    }

    return
  }

  if (wifi || preview) {
    return
  }

  if (gitOpen) {
    press('f')

    return
  }

  if (event.offsetY < canvas.clientHeight * 16 / 135) {
    press('i')

    return
  }

  if (!detail) {
    selected = event.offsetX < canvas.clientWidth / 2 ? leftAgent : 1 - leftAgent
  }

  press('Enter')
}
$('#reset').onclick = reset
$('#demoAlert').onclick = () => {
  if (!live && asleep) {
    change(agents[selected].state === 3 ? 2 : 3)
    report()

    if (asleep) {
      $('output').textContent = 'Ответ во входящих · пробуждение от уведомлений отключено'
    }
  }
}
$('#sound').onclick = () => {
  sound = !sound
  $('#sound').setAttribute('aria-pressed', sound)
  $('#waves').setAttribute('d', sound ? 'M16 8q4 4 0 8M19 5q7 7 0 14' : 'm16 10 5 5m0-5-5 5')
  playSignal(selected)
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

const badges = [
  '..44444...4445444.444454444555555555344454443344454443344454443333333333.........',
  '....3.......333......111.....11211....11211....11111...3311133..3.555.3.....4....',
  '.22..333.2..2.3.3..22..333..2....3...2..333...2.33.....223.....2..2......22......',
  '......3.......33.....1133...111133..2111133...111133....33.33....33..3.....3.....',
  '.........111111111211111112121111121112111211111222111121111121222222222.........',
  '..2...55.222..155..222115....1111.....11112...5511222..55..2222......22..........'
]

function operationBadge(state, x, y, phase) {
  const kind = state === 15 ? (phase < 6 ? 9 : 10) : state
  const ink = ['', '#fff3d6', '#63e6ff', '#ff616f', '#e49450', '#ffdc63']
  const rise = kind === 10 ? phase : Math.abs(6 - phase)
  const left = x + 15 + (kind === 13 ? phase : 0)
  const top = y + 5 - rise
  const sprite = badges[kind - 9]

  for (let i = 0; i < sprite.length; i++) {
    if (sprite[i] !== '.') {
      box(left + (i % 9) * 2, top + Math.floor(i / 9) * 2, 2, 2, ink[sprite[i]])
    }
  }

  if (kind === 10) {
    box(left + 8, top + 17, 2, 2 + phase % 4, '#ff9359')
  } else if (phase % 6 < 4) {
    box(left + 17, top - 2, 6, 2, '#ffdc63')
    box(left + 19, top - 4, 2, 6, '#ffdc63')
  }
}

function character(index, x, y) {
  const { color, activity } = agents[index]
  const state = activityPoses[activity] ?? agents[index].state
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

  if (mark) {
    text(mark, x + 23, y + 7 + lift, state === 6 ? '#ff737e' : statusColor(agents[index], color), 13)
  }

  for (const side of [-1, 1]) {
    const tap = state === 0 && (phase % 2 ? 1 : -1) === side
    const reach = state === 5 || state === 3 ? 21 : 16
    let hand = tap ? 22 : 26

    if (state >= 9 && side === 1) {
      hand = 21 - Math.abs(6 - phase)
    } else if (state === 1 && side === -1) {
      hand = 6 + phase % 4
    } else if (state === 3 || state === 5) {
      hand = state === 3 ? 10 + lift : 16
    }

    box(x + side * reach - 3, y + hand, 6, 5, color)
  }

  if (state >= 9) {
    operationBadge(state, detail ? x - 6 : x, y, phase)
  } else if (state === 7) {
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

function sessionTitle(agent, x, y, width, left = false) {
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
  text(title, left || overflow ? x - width / 2 - shift : x, y, agent.color, 10, left || overflow ? 'left' : 'center')
  ctx.restore()
}

function drawShortcuts(agent) {
  const profile = profiles[agent.name]
  const item = profile[preview.key]
  const warning = '#ff828a'
  const color = item && needsCheck(item) ? warning : agent.color
  const page = agent.name === 'Claude' ? (preview.numeric ? ' 2/2' : ' 1/2') : ''
  const title = { draft: 'ЧЕРНОВИК', check: 'ПРОВЕРЬ АДРЕСАТА', done: 'БЕЗ ОТПРАВКИ' }
  box(0, 0, 240, 135, '#10152b')
  text(agent.name, 9, 13, agent.color, 11, 'left')
  text(item ? title[preview.stage] : 'КОМАНДЫ' + page, 231, 13, color, 10, 'right')

  if (agent.sessionName) {
    sessionTitle(agent, 120, 30, 218)
  } else {
    text(agent.project, 120, 30, agent.color)
  }

  if (item) {
    box(5, 39, 230, 72, color)
    box(7, 41, 226, 68, '#222b46')
    text(preview.key.toUpperCase() + ' · ' + (live ? 'LIVE' : preview.stage === 'done' ? 'Демо завершено' : 'Только демо'), 120, 57, color)

    if (item.length > 26) {
      const split = item.lastIndexOf(' ', 22)
      text(item.slice(0, split), 120, 79, '#fff', 12)
      text(item.slice(split + 1), 120, 96, '#fff', 12)
    } else {
      text(item, 120, 88, '#fff', 14)
    }

    const back = preview.stage === 'done' ? 'назад' : 'отмена'
    text('ENTER ' + $('#enterHint').textContent + '   ESC ' + back, 120, 129, '#b8bfe0')
  } else {
    const keys = preview.numeric ? numberKeys : letterKeys
    const height = preview.numeric ? 20 : 14
    Array.from(keys).forEach((key, i) => {
      const x = 3 + i % 2 * 119
      const y = 35 + Math.floor(i / 2) * height
      const label = profile[key].length > 16 ? 'Проверь коммит…' : profile[key]
      box(x, y, 115, height - 1, '#222b46')
      box(x, y, 15, height - 1, needsCheck(profile[key]) ? warning : agent.color)
      text(key.toUpperCase(), x + 7, y + height / 2 + 3, '#10152b', 10)
      text(label, x + 19, y + height / 2 + 3, '#fff', 10, 'left')
    })
    text(page ? 'SPACE страница   ESC назад' : 'E текст   ESC назад', 120, 131, '#b8bfe0', 9)
  }
}

function draw() {
  if (asleep) {
    return
  }

  if (otaDemo) {
    if (otaDemo.page === 'confirm' && performance.now() >= otaDemo.deadline) {
      otaDemo.page = 'expired'
      report()
    } else {
      drawOta()
    }

    return
  }

  if (reviewDemo) {
    drawReviewDemo()

    return
  }

  if (diagnostics) {
    drawConnection()

    return
  }

  if (panel) {
    drawSettings()

    return
  }

  if (sessionMenu) {
    drawSessionMenu()

    return
  }

  if (inbox) {
    drawInbox()

    return
  }

  if (preview) {
    drawShortcuts(agents[selected])

    return
  }

  if (wifi) {
    drawWifi()

    return
  }

  if (gitOpen) {
    drawGit(agents[selected])

    return
  }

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

  if (preferences[3] === 2) {
    text('☾', 168, 12, '#b2bfdc', 13)
  } else if (preferences[3] || (!preferences[4] && !preferences[5])) {
    text('×', 168, 12, '#b2bfdc', 14)
  }

  const unread = unreadCount()
  const color = unread ? '#85f3cc' : '#959ccc'
  box(125, 4, 12, 8, color)
  box(126, 5, 10, 6, '#0c1124')

  for (let offset = 0; offset < 5; offset++) {
    box(126 + offset, 5 + offset, 1, 1, color)
    box(135 - offset, 5 + offset, 1, 1, color)
  }

  text(unread, 142, 12, color, 10, 'left')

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
    const list = sessionRows(selected) || []
    const number = list.findIndex(row => row.key === agent.key) + 1
    const time = agent.time ? new Date(agent.time).toTimeString().slice(0, 8) : '—'

    if (agent.sessionName) {
      sessionTitle(agent, 152, 35, 150)
    } else {
      text(title, 76, 36, agent.color, 12, 'left')
    }

    text(list.length ? number + '/' + list.length + ' ' + title : '—', 76, 49, '#b4b7e0', 10, 'left')
    text(live ? (selected ? 'Начало ' : 'Запуск ') + time : actions[agent.state], 76, 62, '#fff', 10, 'left')
    const sample = agent.context
    const total = sample?.source === 'codex' ? ' / ' + shortTokens(sample.limit) : ''
    const tokens = sample?.percent != null ? '  ' + shortTokens(sample.used) + total : ''
    text('CTX ' + contextLabel(sample) + tokens, 76, 77, contextColor(sample?.percent), 11, 'left')
    const timer = duration(agent, selected)
    text([displayState(agent), timer].filter(Boolean).join('   '), 120, 106, statusColor(agent, agent.color), 12)
  } else {
    agents.forEach(({ name, color, state }, index) => {
      const x = index === leftAgent ? 60 : 180
      const active = index === selected
      text(name, x, 28, color, 12)
      contextBar(agents[index], x)
      character(index, x, 49)
      sessionTitle(agents[index], x, 99, 112)
      text(displayState(agents[index]), x, 111, statusColor(agents[index], '#fff'), 11)

      if (active) {
        box(x - 49, 114, 98, 2, color)
        text('▶', x - 33, 27, color, 8)
      }
    })
  }

  box(0, 117, 240, 18, '#222b46')
  const hint = detail ? 'F Git   Esc назад   L сессии   H связь' : 'L чаты  F Git  I вход  K меню  H связь'
  const mac = !live && demoChats[0].filter(row => row.macPrompt).length
  const test = !live && agent.state === 2 && !agent.macPrompt
  text(mac ? 'L Check Mac ' + mac : test ? 'Тесты?   Y да    N нет' : hint, 120, 130, mac ? '#ffe574' : '#d3dbfb', 10)
}

mode.hidden = !live
mode.onclick = () => {
  live = !live
  setMode()
}
setMode()

if (offlineDemo && document.documentElement.dataset.offline !== 'context') {
  const start = document.documentElement.dataset.offline
  const pages = { connection: 'h', settings: 'o', sessions: 'l', git: 'f' }
  press(pages[start] || 'i')
}

if (live) {
  poll()
}
setInterval(() => {
  if (!document.hidden) {
    updateScreen()
  }

  if (!document.hidden && !asleep) {
    tick += reduced.matches ? 0 : 1
    draw()
  }
}, 180)
