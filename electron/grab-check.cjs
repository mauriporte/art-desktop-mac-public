// Electron check: Electron electron/grab-check.cjs [outDir]
// opens the real editor, Ask and Pin windows on a 50x50 grab in English and Español, at their size and narrowed to the
// minimum, and fails when a button sits outside the window; a PNG of each goes to outDir
const { app, nativeImage, BrowserWindow, screen, ipcMain } = require('electron')
const path = require('path'), fs = require('fs'), os = require('os')
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'art-grab-check-'))) // not the app's own settings
const grab = require('./grab.cjs')
const out = process.argv.find((a, i) => i > 1 && !a.endsWith('.cjs') && !a.startsWith('-')) ?? os.tmpdir()
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
const OFF = `[...document.querySelectorAll('button')].filter((b) => { const r = b.getBoundingClientRect()
  return !(r.width && r.left >= 0 && r.top >= 0 && r.right <= innerWidth + 0.5 && r.bottom <= innerHeight + 0.5) }).map((b) => b.title || b.textContent || '?')`
const SHOW = `document.querySelectorAll('[class~="group-hover:block"]').forEach((b) => b.style.display = 'block')` // the pin shows Close on hover

app.on('window-all-closed', () => {}) // one window at a time: closing it must not end the check
app.whenReady().then(async () => {
  ipcMain.handle('house:get', () => { try { return require('./house.cjs')() } catch { return {} } }) // the app's own handlers, minus the network
  ipcMain.handle('accent:get', () => null)
  grab.setup({ loadPage: (win, view) => win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'), { query: { view } }), hideNotch: () => () => {}, windowRects: async () => [] })
  const img = nativeImage.createFromBuffer(Buffer.alloc(50 * 50 * 4, 128), { width: 50, height: 50 })
  const display = screen.getPrimaryDisplay()
  let bad = 0
  for (const lang of ['en', 'es']) for (const [name, open] of [['edit', () => grab.openEditor(img, display)], ['ask', () => grab.openAsk(img, display)], ['pin', () => grab.pin(img.toDataURL())]]) {
    const before = new Set(BrowserWindow.getAllWindows())
    open()
    await wait(300)
    const win = BrowserWindow.getAllWindows().find((w) => !before.has(w))
    await win.webContents.executeJavaScript(`localStorage.setItem('lang', '${lang}')`); win.webContents.reload(); await wait(2500)
    for (const size of ['opened', 'narrowed']) {
      if (size === 'narrowed') { win.setSize(10, 10); await wait(800) }
      await win.webContents.executeJavaScript(SHOW)
      const off = await win.webContents.executeJavaScript(OFF), n = await win.webContents.executeJavaScript(`document.querySelectorAll('button').length`)
      const [w, h] = win.getSize()
      fs.writeFileSync(path.join(out, `grab-${name}-${lang}-${size}.png`), (await win.webContents.capturePage()).toPNG())
      console.log(`${name} ${lang} ${size} ${w}x${h}: ${n} buttons, outside: ${off.length ? off.join(', ') : 'none'}`)
      if (off.length || !n) bad++
    }
    win.destroy()
  }
  console.log(bad ? `FAIL (${bad})` : 'grab check ok')
  app.exit(bad ? 1 : 0)
})
