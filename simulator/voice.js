const mic = $('#mic')
const voiceStatus = $('#voiceStatus')
let recording = null

function releaseMic(session) {
  clearTimeout(session.timer)
  session.node?.disconnect()
  session.stream?.getTracks().forEach(track => track.stop())

  if (session.audio && session.audio.state !== 'closed') {
    session.audio.close().catch(() => {})
  }
}

function cancelVoice(hint = '') {
  if (recording) {
    recording.controller.abort()
    releaseMic(recording)
    recording = null
  }

  mic.disabled = false
  mic.textContent = 'Диктовать'
  mic.setAttribute('aria-pressed', 'false')
  voiceStatus.textContent = hint

  if (draft) {
    renderComposer()
  }
}

async function finishVoice(session) {
  if (recording !== session || session.phase !== 'recording') {
    return
  }

  session.phase = 'processing'
  releaseMic(session)
  mic.disabled = true
  mic.textContent = 'Распознаю…'
  voiceStatus.textContent = 'Обработка на Mac'

  if (session.chunks.length < 3) {
    cancelVoice('Слишком короткая запись')

    return
  }

  try {
    const response = await fetch('/dictate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-AgentDeck': '1' },
      signal: AbortSignal.any([session.controller.signal, AbortSignal.timeout(35000)]),
      body: new Blob(session.chunks)
    })
    const result = response.ok ? await response.json() : null

    if (recording !== session) {
      return
    }

    if (!result) {
      cancelVoice(response.status === 429 ? 'Диктовка занята' : 'Проверь русскую диктовку на Mac')

      return
    }

    if (!result.text) {
      cancelVoice('Не удалось разобрать речь')

      return
    }

    const next = [message.value.trimEnd(), result.text].filter(Boolean).join(' ')

    if (next.length > message.maxLength) {
      cancelVoice('Не хватило места · сократи текст')

      return
    }

    message.value = next
    cancelVoice('Проверь распознанный текст')
    message.focus()
  } catch {
    if (recording === session) {
      cancelVoice('Нет ответа от локального Bridge')
    }
  }
}

async function startVoice() {
  if (!composer.open || draft?.stage !== 'edit' || recording) {
    return
  }

  if (!navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) {
    cancelVoice('Микрофон недоступен в этом браузере')

    return
  }

  const session = { chunks: [], phase: 'request', controller: new AbortController() }
  recording = session
  mic.textContent = 'Отменить'
  voiceStatus.textContent = 'Жду доступ к микрофону'
  renderComposer()

  try {
    const audio = new AudioContext({ sampleRate: 16000 })
    session.audio = audio
    await audio.resume()
    await audio.audioWorklet.addModule('/pcm.js')

    if (recording !== session) {
      return
    }

    session.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } })

    if (recording !== session) {
      releaseMic(session)

      return
    }

    const node = new AudioWorkletNode(audio, 'mono-recorder', { numberOfOutputs: 0 })
    session.node = node
    session.phase = 'recording'
    mic.textContent = 'Стоп'
    mic.setAttribute('aria-pressed', 'true')
    voiceStatus.textContent = 'Запись · 0 / 30 с'
    node.port.onmessage = ({ data }) => {
      if (session.phase !== 'recording' || recording !== session) {
        return
      }

      session.chunks.push(data)
      const count = session.chunks.length

      if (count % 10 === 0) {
        voiceStatus.textContent = 'Запись · ' + count / 10 + ' / 30 с'
      }

      if (count >= 300) {
        finishVoice(session)
      }
    }
    session.timer = setTimeout(() => finishVoice(session), 30000)
    audio.createMediaStreamSource(session.stream).connect(node)
  } catch (error) {
    if (recording === session) {
      cancelVoice(error.name === 'NotAllowedError' ? 'Нет доступа к микрофону' : 'Микрофон недоступен')
    }
  }
}

mic.onclick = () => {
  if (!recording) {
    startVoice()
  } else if (recording.phase === 'request') {
    cancelVoice()
  } else {
    finishVoice(recording)
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden && recording) {
    cancelVoice('Запись отменена')
  }
})
