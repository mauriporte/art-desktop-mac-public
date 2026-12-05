// Joint Remote receiver for this PC: his other devices see what's playing here
// and use the PC like they use each other. Same protocol as Joint Remote's Receiver.kt and the Linux desktop's art-receiver:
//   POST /pair/start   shows a 6-digit code on this screen (a Windows notification)
//   POST /pair/finish  {id, name, kind, code} -> {id, name, kind, secret}; the code works once, for a minute, 3 tries
//   POST /cmd          signed: {type: now} | {type: key, key} | {type: text, text} | {type: link, url} | {type: vis, vis} | {type: launch, app}
// Identity and paired devices are the ones the PC uses as a sender (~/.config/art-desktop/joint-remote.json), so each
// device sees one the PC whichever side paired. Announced as _jointremote._tcp (announce.ps1).
const http = require('http')
const crypto = require('crypto')
const os = require('os')
const path = require('path')
const { Notification, shell } = require('electron')
// the music visualizer (projectM, when installed): next / prev / lock (toggles there), one UDP word to this Mac only
const VIS = new Set(['next', 'prev', 'lock', 'lock on', 'lock off', 'follow', 'follow on', 'follow off'])
// is projectM running here: it answers "status" with one JSON line within ~300 ms (Global Player contract v2); no answer
// = not running. Never test-bind its port: that can grab it while projectM starts
const visStatus = (port = 47778) => new Promise((ok) => {
  const u = require('dgram').createSocket('udp4'), done = (v) => { clearTimeout(t); try { u.close() } catch {}; ok(v) }
  const t = setTimeout(() => done(false), 300)
  u.on('message', (m) => { try { const j = JSON.parse(String(m)); done(j.projectm ? { locked: !!j.locked, follow: !!j.follow, preset: String(j.preset ?? '') } : false) } catch { done(false) } })
  u.on('error', () => done(false))
  u.send('status', port, '127.0.0.1', (e) => e && done(false))
})
// Joint Remote's open buttons (launch-buttons.md, final 29/11): each app id is one of this Mac's house.json "launch"
// entries, the same ones the dashboard tiles use (Flux Music = the screensaver via saver.sh). Installed = the program
// and every absolute path in its args exist
const APPS = { flux_music: 'Flux Music', projectm: 'projectM' }
const launchSpec = (id, h = require('./house.cjs')()) => {
  const l = Object.hasOwn(APPS, id) && Object.hasOwn(h.launch ?? {}, APPS[id]) && h.launch[APPS[id]]
  const args = Array.isArray(l?.args) ? l.args.map(String) : []
  return l?.exe && [l.exe, ...args.filter((a) => a.startsWith('/'))].every((f) => require('fs').existsSync(f)) ? { exe: l.exe, args } : null
}
// one of them at a time on the screen, like JLDW's flux_agent: opening one first closes the other
// (Flux Music = the screensaver, so ScreenSaverEngine; projectM = its binary)
const CLOSES = { projectm: ['-f', 'ScreenSaverEngine'], flux_music: ['-f', 'projectM.app/Contents/MacOS/projectm-music'] }
const installed = () => Object.fromEntries(Object.keys(APPS).map((id) => [id, !!launchSpec(id)]))
// "follow the phone" survives projectM being closed: the Mac projectM keeps it in
// ~/Library/Application Support/projectM/follow.txt ("1"/"0") and reads it at start; while it's closed, the follow words
// set (on/off) or flip that file here instead (same as Windows' follow.txt next to its exe)
const followFile = () => path.join(os.homedir(), 'Library', 'Application Support', 'projectM', 'follow.txt')
const followRead = (f = followFile()) => { try { return require('fs').readFileSync(f, 'utf8').trim() === '1' } catch { return false } }
const followWrite = (w, f = followFile()) => {
  const v = w === 'follow on' ? true : w === 'follow off' ? false : !followRead(f)
  require('fs').mkdirSync(path.dirname(f), { recursive: true }); require('fs').writeFileSync(f, v ? '1' : '0'); return v
}
const vis = (w) => new Promise((ok) => { const u = require('dgram').createSocket('udp4'); u.send(w, 47778, '127.0.0.1', (e) => { u.close(); ok(!e) }) })
const remote = require('./remote.cjs')
const cfAccess = require('./cf-access.cjs')

const PORT = 8733, SKEW_MS = 30000
const seen = new Map() // nonce -> ms: a signed request can't be sent twice
let pairing = { code: null, until: 0, tries: 0 }

const sign = (secret, method, p, t, nonce, body) => crypto.createHmac('sha256', secret).update(`${method}\n${p}\n${t}\n${nonce}\n${body}`).digest('base64')
function verify(secret, method, p, t, nonce, body, sig, now) {
  if (Math.abs(now - t) > SKEW_MS || nonce.length < 8 || nonce.length > 64) return false
  for (const [n, at] of seen) if (now - at > 2 * SKEW_MS) seen.delete(n)
  const want = Buffer.from(sign(secret, method, p, t, nonce, body)), got = Buffer.from(String(sig))
  if (seen.has(nonce) || want.length !== got.length || !crypto.timingSafeEqual(want, got)) return false
  seen.set(nonce, now)
  return true
}
// paired by id, or (pairs made from this PC as the sender keep no id) by address
const peerFor = (peers, id, host) => Object.values(peers).find((p) => p.id && p.id === id) ?? peers[host]

// Windows virtual keys for Joint Remote's key names; Win+key ones open Windows' own panels
const VK = { up: 0x26, down: 0x28, left: 0x25, right: 0x27, center: 0x0D, back: 0xA6, volume_up: 0xAF, volume_down: 0xAE, mute: 0xAD }
const WIN = { home: 0x44 /* Win+D: the desktop */, recents: 0x09 /* Win+Tab */, notifications: 0x4E /* Win+N */ }
const MEDIA = { play_pause: 'play', next: 'next', previous: 'prev', play: 'resume', pause: 'pause', stop: 'stop' }

let localCommand = null // this PC's own answers, for the dashboard's Global Player (its own row needs no signing)
const local = (j) => (localCommand ? localCommand(j) : Promise.resolve([503, { error: 'not ready' }]))

function setup({ winCmd }) {
  async function readMedia() {
    const m = await winCmd('media')
    if (!m || m.error || !m.app) return { state: 'none' }
    const art = m.hasArt ? (await winCmd('mediaart'))?.art ?? null : null
    return { app: m.app, appLabel: m.app, title: m.title, artist: m.artist, state: m.playing ? 'playing' : 'paused', position: m.position ?? 0,
      duration: m.duration ?? 0, updatedAt: m.updatedAt ?? Date.now(), art }
  }
  // Joint Remote's Global Player waits 3 s, and the Spotify/Music read can take up to 8 (a pending macOS Automation
  // prompt blocks it): answer within ~0.8 s with the last reading while a fresh one finishes in the background
  let lastMedia = { state: 'none' }, reading = null
  const media = () => {
    reading ??= readMedia().then((v) => (lastMedia = v)).catch(() => lastMedia).finally(() => { reading = null })
    return Promise.race([reading, new Promise((ok) => setTimeout(() => ok(lastMedia), 800))])
  }
  async function nowPlaying() {
    const [m, projectm] = await Promise.all([media(), visStatus()])
    return { ...m, projectm, follow: projectm ? projectm.follow : followRead(), apps: installed() }
  }
  async function command(j) {
    if (j.type === 'now') return [200, await nowPlaying()]
    if (j.type === 'key') {
      if (MEDIA[j.key]) { const r = await winCmd(`mediactl ${MEDIA[j.key]}`); return r ? [200, { ok: true }] : [409, { error: 'nothing is playing here' }] }
      if (VK[j.key]) { await winCmd(`key ${VK[j.key]}`); return [200, { ok: true }] }
      if (WIN[j.key]) { await winCmd(`winvk ${WIN[j.key]}`); return [200, { ok: true }] }
      return [501, { error: `this device can't press ${j.key}` }]
    }
    if (j.type === 'text') { await winCmd(`type ${Buffer.from(String(j.text ?? '')).toString('base64')}`); return [200, { ok: true }] }
    if (j.type === 'link') {
      if (!/^https?:\/\//i.test(String(j.url))) return [400, { error: 'only web links' }]
      await shell.openExternal(j.url)
      return [200, { ok: true }]
    }
    if (j.type === 'vis') {
      const w = j.vis ?? j.action // "vis" is the agreed key; "action" also accepted, like Windows
      if (!VIS.has(w)) return [400, { error: 'unknown visualizer action' }]
      // projectM closed: the follow words still take effect, in its follow.txt (read when it next starts)
      if (w.startsWith('follow') && !(await visStatus())) {
        try { return [200, { ok: true, follow: followWrite(w) }] } catch (e) { return [500, { error: e.message }] }
      }
      return (await vis(w)) ? [200, { ok: true }] : [503, { error: "couldn't reach the visualizer" }]
    }
    if (j.type === 'launch') {
      if (!Object.hasOwn(APPS, j.app)) return [400, { error: 'unknown app' }]
      const l = launchSpec(j.app)
      if (!l) return [404, { error: 'not installed here' }]
      require('child_process').spawnSync('pkill', CLOSES[j.app]) // nothing running = exit 1, fine
      try { require('child_process').spawn(l.exe, l.args, { detached: true, stdio: 'ignore' }).unref(); return [200, { ok: true }] }
      catch (e) { return [500, { error: e.message }] }
    }
    return [400, { error: 'unknown command' }]
  }
  localCommand = command
  function pairStart() {
    if (Date.now() < pairing.until - 55000) return [429, { error: 'wait a moment' }] // a new code at most every 5 s
    const code = String(crypto.randomInt(1000000)).padStart(6, '0')
    pairing = { code, until: Date.now() + 60000, tries: 0 }
    new Notification({ title: 'Joint Remote pairing code', body: code, urgency: 'critical', timeoutType: 'never' }).show()
    return [200, { ok: true }]
  }
  function pairFinish(j, host) {
    if (!pairing.code || Date.now() > pairing.until) return [403, { error: 'no code on screen: start pairing again' }]
    if (String(j.code ?? '') !== pairing.code) { if (++pairing.tries >= 3) pairing.code = null; return [403, { error: 'wrong code' }] }
    pairing.code = null
    const st = remote.jrStore(), secret = crypto.randomBytes(32)
    st.peers[host] = { name: j.name || host, id: j.id, kind: j.kind || '', secret: secret.toString('base64') }
    remote.jrSave(st)
    return [200, { id: st.id, name: os.hostname(), kind: 'desktop', secret: secret.toString('base64') }]
  }

  cfAccess.start()
  const server = http.createServer((req, res) => {
    if (cfAccess.handle(req, res)) return // the Cloudflare token page (cf-access.cjs)
    const reply = (status, obj) => { const b = JSON.stringify(obj); res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b), Connection: 'close' }); res.end(b) }
    if (req.method !== 'POST') return reply(405, { error: 'POST only' })
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (d) => { body += d; if (body.length > 20000) { reply(413, { error: 'too big' }); req.destroy() } })
    req.on('end', async () => {
      try {
        const j = JSON.parse(body || '{}'), host = req.socket.remoteAddress.replace(/^::ffff:/, '')
        if (req.url === '/pair/start') return reply(...pairStart())
        if (req.url === '/pair/finish') return reply(...pairFinish(j, host))
        if (req.url !== '/cmd') return reply(404, { error: 'not found' })
        const peer = peerFor(remote.jrStore().peers, req.headers['x-id'] ?? '', host)
        if (!peer) return reply(401, { error: 'not paired' })
        if (!verify(Buffer.from(peer.secret, 'base64'), 'POST', '/cmd', Number(req.headers['x-time'] ?? 0), String(req.headers['x-nonce'] ?? ''), body, req.headers['x-sig'] ?? '', Date.now()))
          return reply(401, { error: 'bad signature or clock' })
        reply(...await command(j))
      } catch (e) { reply(400, { error: e.message || 'bad request' }) }
    })
  })
  server.on('error', (e) => console.error('receiver:', e.message))
  server.listen(PORT, '0.0.0.0')

  // the network announcement, for as long as the app runs (one left by a killed app is stopped first)
  if (process.platform === 'darwin') {
    const ann = require('./mac.cjs').announce(os.hostname().replace(/\.local$/, ''), PORT, remote.jrStore().id)
    remote.jrSave(remote.jrStore())
    return () => { server.close(); ann.kill() }
  }
  try { require('child_process').execFileSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | ? CommandLine -match 'announce\.ps1' | % { Stop-Process -Id $_.ProcessId -Force }"], { windowsHide: true, timeout: 15000 }) } catch {}
  const ann = require('child_process').spawn('powershell.exe', ['-NoProfile', '-File', path.join(__dirname, 'announce.ps1'),
    '-Name', os.hostname(), '-Port', String(PORT), '-Id', remote.jrStore().id], { windowsHide: true })
  remote.jrSave(remote.jrStore()) // the announced id is the one pairing hands out
  return () => { server.close(); ann.kill() }
}

// quick checks, no network: electron.exe electron/receiver.cjs --selftest (ELECTRON_RUN_AS_NODE=1)
if (process.argv.includes('--selftest')) {
  const k = Buffer.alloc(32, 'k'), s = sign(k, 'POST', '/cmd', 1000, 'abcdefgh', '{}')
  console.assert(!verify(k, 'POST', '/cmd', 1000, 'abcdefgh', '{"x":1}', s, 1000), 'body changed')
  console.assert(!verify(k, 'POST', '/cmd', 1000, 'abcdefgh', '{}', s, 1000 + SKEW_MS + 1), 'stale')
  console.assert(verify(k, 'POST', '/cmd', 1000, 'abcdefgh', '{}', s, 1000), 'good')
  console.assert(!verify(k, 'POST', '/cmd', 1000, 'abcdefgh', '{}', s, 1000), 'replayed')
  const peers = { '1.1.1.1': { id: 'a' }, '2.2.2.2': {} }
  console.assert(peerFor(peers, 'a', '9.9.9.9') === peers['1.1.1.1'] && peerFor(peers, 'b', '2.2.2.2') === peers['2.2.2.2'] && !peerFor(peers, 'b', '9.9.9.9'), 'peers')
  console.assert(VIS.has('lock') && VIS.has('follow off') && !VIS.has('quit') && !VIS.has('next '), 'vis words')
  // a fake projectM on 47778 answers status; then nothing does
  const fake = require('dgram').createSocket('udp4')
  fake.on('message', (m, r) => fake.send(JSON.stringify({ projectm: true, locked: true, follow: true, group: 'g', preset: 'p.milk' }), r.port, r.address))
  fake.bind(0, '127.0.0.1', async () => {
    const port = fake.address().port, on = await visStatus(port); fake.close()
    console.assert(on && on.locked === true && on.follow === true && on.preset === 'p.milk', 'status answered')
    console.assert((await visStatus(port)) === false, 'no projectM')
    if (process.argv.includes('--live')) console.log('live projectM:', JSON.stringify(await visStatus()))
    const h = { launch: { 'Flux Music': { exe: process.execPath, args: ['x', process.execPath] }, projectM: { exe: process.execPath, args: ['/no/such/file'] } } }
    console.assert(launchSpec('flux_music', h)?.exe === process.execPath, 'installed')
    console.assert(Object.keys(CLOSES).sort().join() === Object.keys(APPS).sort().join() && CLOSES.projectm[1] === 'ScreenSaverEngine', 'each app closes the other')
    console.assert(launchSpec('projectm', h) === null && launchSpec('projectm', {}) === null && launchSpec('toString', h) === null, 'not installed')
    const ff = path.join(os.tmpdir(), `art-follow-${process.pid}`, 'follow.txt')
    console.assert(followWrite('follow on', ff) === true && followRead(ff) === true, 'follow on sets')
    console.assert(followWrite('follow on', ff) === true, 'follow on stays on')
    console.assert(followWrite('follow', ff) === false && followWrite('follow off', ff) === false && followRead(ff) === false, 'flip and off')
    require('fs').rmSync(path.dirname(ff), { recursive: true, force: true })
    console.log('selftest done'); process.exit(0)
  })
}

module.exports = { setup, local }
