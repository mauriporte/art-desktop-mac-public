// Talk to a voice assistant from the notch: HA's Assist pipeline in house.json (jarvis.pipeline, by id or name; more
// assistants under "assistants": { <key>: { pipeline, name, ... } }, picked by a tab's "talk": "<key>"), driven over
// HA's WebSocket API. Voice: 16 kHz 16-bit mono PCM chunks streamed into the pipeline's speech-to-text; text: straight
// to the agent. The answer is spoken with house.json's TTS unless the assistant already answers on its own speaker.
const house = require('./house.cjs')
const conversations = {} // per assistant: keeps the conversation going between turns
let run = null // { ws, handler } while a voice turn is open

const conf = () => require('./remote.cjs').haConf() // ha.json, with the public address when away from home
// the assistant a card talks to: one of house.json "assistants", else the main one ("jarvis")
const pick = (who) => (who && house().assistants?.[who]) || house().jarvis || {}

// opens an authenticated HA WebSocket; resolves with { ws, send(msg) -> id }
function connect(onMessage) {
  return new Promise((resolve, reject) => {
    const c = conf()
    const ws = new WebSocket(c.url.replace(/^http/, 'ws') + '/api/websocket')
    let id = 0
    const api = { ws, send: (m) => { ws.send(JSON.stringify({ id: ++id, ...m })); return id } }
    ws.binaryType = 'arraybuffer'
    ws.onerror = () => reject(new Error('Home Assistant not reachable'))
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data)
      if (m.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: c.token }))
      else if (m.type === 'auth_invalid') reject(new Error('HA token rejected'))
      else if (m.type === 'auth_ok') resolve(api)
      else onMessage(m, api)
    }
  })
}

async function pipelineId(api, want) {
  return new Promise((resolve) => {
    const asked = api.send({ type: 'assist_pipeline/pipeline/list' })
    // by id first: HA renames pipelines (the old «the assistant» became «Luna», 29/11)
    api.onList = (m) => m.id === asked && resolve((m.result.pipelines.find((p) => p.id === want) ?? m.result.pipelines.find((p) => p.name === want))?.id ?? m.result.preferred_pipeline)
  })
}

// runs one the assistant turn; emit(event) gets {stage, text?, reply?, error?}; resolves when the run is open (voice: ready for audio).
// dictate: speech-to-text only (Whisper writes out what the user said; no agent turn), e.g. for replying to a Claude session
async function start(emit, text, dictate = false, who) {
  if (run) stop()
  let api
  const opened = new Promise((resolve, reject) => {
    connect((m, a) => {
      a.onList?.(m)
      if (m.type === 'result' && m.success === false) { emit({ stage: 'error', error: m.error?.message }); reject(new Error(m.error?.message)) }
      if (m.type !== 'event') return
      const ev = m.event
      if (ev.type === 'run-start') { if (run) run.handler = ev.data?.runner_data?.stt_binary_handler_id; resolve() }
      if (ev.type === 'stt-end') emit({ stage: 'heard', text: ev.data?.stt_output?.text ?? '' })
      if (ev.type === 'intent-end') {
        const out = ev.data?.intent_output
        conversations[who ?? ''] = out?.conversation_id ?? conversations[who ?? '']
        emit({ stage: 'reply', reply: out?.response?.speech?.plain?.speech ?? '' })
      }
      if (ev.type === 'error') emit({ stage: 'error', error: ev.data?.message })
      if (ev.type === 'run-end') { emit({ stage: 'done' }); a.ws.close(); if (run?.ws === a.ws) run = null }
    }).then(async (a) => {
      api = a
      run = { ws: a.ws, handler: null }
      const pipeline = await pipelineId(a, pick(who).pipeline)
      a.send({ type: 'assist_pipeline/run', pipeline, conversation_id: conversations[who ?? ''] ?? null,
        ...(text != null ? { start_stage: 'intent', end_stage: 'intent', input: { text } }
          : { start_stage: 'stt', end_stage: dictate ? 'stt' : 'intent', input: { sample_rate: 16000 } }) })
    }, reject)
  })
  await opened
  return !!api
}

// one chunk of 16 kHz 16-bit mono PCM, prefixed with the pipeline's binary handler id
function audio(chunk) {
  if (run?.handler == null || run.ws.readyState !== 1) return
  run.ws.send(Buffer.concat([Buffer.from([run.handler]), Buffer.from(chunk)]))
}

// end of speech: an empty frame with just the handler id
function stop() {
  if (run?.handler != null && run.ws.readyState === 1) run.ws.send(Buffer.from([run.handler]))
}

// Piper's spoken answer as a URL the page can play (none when the Google Mini answers instead)
async function speech(message, language, who) {
  const c = conf(), h = { Authorization: `Bearer ${c.token}`, 'Content-Type': 'application/json' }
  const j = pick(who)
  // the assistant already answers on a speaker of its own (house.json jarvis.speakerSwitch on): don't speak twice
  const spk = j.speakerSwitch && await fetch(`${c.url}/api/states/${j.speakerSwitch}`, { headers: h }).then((r) => r.json()).catch(() => null)
  if (spk?.state === 'on') return null
  const r = await fetch(`${c.url}/api/tts_get_url`, { method: 'POST', headers: h, body: JSON.stringify({ engine_id: j.tts || 'tts.piper', message, language }) })
  if (!r.ok) return null
  const { url, path: p } = await r.json()
  return url || (p && c.url + p)
}

module.exports = { start, audio, stop, speech, pick }
