// Run with Electron, not Node: npx electron packages/ui/src/renderer_v2/styles/desktopScrollbars.extreme.spec.cjs
// Compare layout in CSS pixels, not just pseudo-element styles: a standard
// scrollbar-width/color can silently disable Chromium's styled scrollbar.
const { app, BrowserWindow } = require('electron')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const sass = require('sass')

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'gyshell-scrollbars-'))
app.setPath('userData', profile)
app.on('quit', () => fs.rmSync(profile, { recursive: true, force: true }))
const renderer = path.resolve(__dirname, '..')
const styles = [
  'styles/global', 'components/Chat/chat', 'components/Chat/richInput',
  'components/FileSystem/filesystem', 'components/Monitor/monitor',
  'components/Terminal/terminal', 'components/Terminal/xtermView',
  'components/Terminal/block/terminalBlock', 'components/Settings/settings',
  'components/Common/overlayScrollbar', 'components/Layout/panelTabStrip',
  'components/Layout/panelTabMenu', 'components/ListPanel/listPanel',
].map(file => sass.compile(path.join(renderer, `${file}.scss`), { logger: sass.Logger.silent }).css)

// An unstyled scroller in this same window is the native thin reference.
// Its gutter can be zero with overlay scrollbars; don't assume an OS width.
const html = `<!DOCTYPE html><style>
${fs.readFileSync(require.resolve('@xterm/xterm/css/xterm.css'), 'utf8')}
${styles.join('\n')}
.fixture { position: absolute; display: block; width: 160px; height: 120px; border: 0; padding: 0; }
.fixture > i { display: block; width: 900px; height: 700px; }
</style><div id="surface" class="fixture"><i></i></div>
<div id="reference" class="fixture" style="left:170px; overflow:auto; scrollbar-width:thin"><i></i></div>
<div class="xterm-host" style="position:absolute;left:350px;width:420px;height:260px"></div>`

async function check() {
  const win = new BrowserWindow({ show: false, width: 900, height: 500, webPreferences: { backgroundThrottling: false } })
  const web = win.webContents
  await web.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
  const evaluate = script => web.executeJavaScript(script)
  const measure = name => evaluate(`(() => {
    const el = document.getElementById('surface'); el.className = 'fixture ' + ${JSON.stringify(name)};
    const style = getComputedStyle(el);
    return { x: el.offsetHeight - el.clientHeight, y: el.offsetWidth - el.clientWidth,
      mode: style.scrollbarWidth, color: style.scrollbarColor, clip: getComputedStyle(el, '::-webkit-scrollbar-thumb').backgroundClip,
      size: getComputedStyle(el, '::-webkit-scrollbar').width, inset: getComputedStyle(el, '::-webkit-scrollbar-thumb').borderLeftWidth };
  })()`)
  const platform = name => evaluate(`document.documentElement.className = 'platform-' + ${JSON.stringify(name)}`)
  const native = await evaluate(`[reference.offsetWidth - reference.clientWidth, reference.offsetHeight - reference.clientHeight]`)
  const mouse = (type, x, y, pressed = false) => web.debugger.sendCommand('Input.dispatchMouseEvent', {
    type, x, y, button: type === 'mouseMoved' && !pressed ? 'none' : 'left', buttons: pressed ? 1 : 0, clickCount: 1,
  })
  const drag = async (x, y, toX, toY) => {
    await mouse('mouseMoved', x, y)
    await mouse('mousePressed', x, y, true)
    await mouse('mouseMoved', toX, toY, true)
    await mouse('mouseReleased', toX, toY)
    await delay(80) // compositor scroll events reach the DOM on a later frame
  }
  web.debugger.attach()
  assert.ok(await evaluate("matchMedia('(pointer: fine) and (forced-colors: none)').matches"), 'requires a desktop pointer')
  for (const osName of ['darwin', 'windows', 'linux']) {
    await platform(osName)
    const darwin = osName === 'darwin'
    const [vertical, horizontal] = darwin ? native : [6, 6]
    for (const area of ['panel-body', 'monitor-panel-body', 'terminal-block-stream', 'settings-content', 'filesystem-list']) {
      const actual = await measure(area)
      assert.equal(actual.y, vertical, `${osName} ${area} vertical slot`)
      assert.equal(actual.mode, darwin ? 'thin' : 'auto')
      if (!darwin) assert.deepEqual([actual.inset, actual.clip, actual.color], ['1px', 'content-box', 'auto'])
    }
    for (const area of ['rich-input-image-strip', 'filesystem-list', 'settings-content']) {
      assert.equal((await measure(area)).x, horizontal, `${osName} ${area} horizontal slot`)
    }
    // under an OverlayScrollbar: it scrolls, and no scrollbar takes room beside what it shows
    for (const [area, axis] of [['panel-tab-strip-bar', 'Left'], ['list-panel-body', 'Top'], ['gyshell-compact-tab-list', 'Top']]) {
      const actual = await measure(`${area} overlay-scroll-area`)
      assert.deepEqual([actual.x, actual.y], [0, 0], `${osName} ${area} has no scrollbar of its own`)
      assert.equal(await evaluate(`surface.scroll${axis} = 20; surface.scroll${axis}`), 20)
    }
    await measure('monitor-panel-body')
    assert.equal(await evaluate("surface.firstChild.style.height = '1px'; surface.offsetWidth - surface.clientWidth"), 0)
    await evaluate("surface.firstChild.style.height = ''")
    console.log(`${osName}: vertical ${vertical}px, horizontal ${horizontal}px; areas under an overlay scrollbar still scroll`)
  }

  // Actual mouse input on a Chromium thumb, not scrollTop assignments. Use
  // the themed branch so the test also works on hosts with overlay scrollbars.
  await measure('filesystem-list')
  await evaluate('surface.scrollTop = surface.scrollLeft = 0; new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
  await drag(157, 6, 157, 72)
  assert.ok(await evaluate('surface.scrollTop > 0'), 'native vertical drag')
  await drag(8, 117, 92, 117)
  assert.ok(await evaluate('surface.scrollLeft > 0'), 'native horizontal drag')

  // Verify the unpainted part of Classic's 14px slider remains draggable.
  await evaluate(fs.readFileSync(require.resolve('@xterm/xterm'), 'utf8'))
  await evaluate(`window.term = new Terminal({ cols: 36, rows: 12 }); term.open(document.querySelector('.xterm-host'));
    new Promise(done => term.write('scrollback\\r\\n'.repeat(160), done))`)
  await evaluate('term.scrollToTop(); new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
  const slider = await evaluate(`(() => { const el = document.querySelector('.scrollbar.vertical .slider');
    const r = el.getBoundingClientRect(); return [Math.ceil(r.left + 1), Math.ceil(r.top + 5), r.width, getComputedStyle(el, '::before').width]; })()`)
  assert.deepEqual(slider.slice(2), [14, '6px'])
  await drag(slider[0], slider[1], slider[0], slider[1] + 75)
  assert.ok(await evaluate('term.buffer.active.viewportY > 0'), 'drag outside the painted Classic thumb')

  await web.debugger.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: true })
  assert.ok(await evaluate("matchMedia('(pointer: coarse)').matches"))
  for (const osName of ['darwin', 'windows', 'linux']) {
    await platform(osName)
    const touch = await measure('filesystem-list')
    assert.deepEqual([touch.mode, touch.size, touch.color], ['auto', 'auto', 'auto'], `${osName} touch uses native controls`)
  }
  await web.debugger.sendCommand('Emulation.setTouchEmulationEnabled', { enabled: false })
  await web.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] })
  assert.ok(await evaluate("matchMedia('(forced-colors: active)').matches"))
  assert.equal((await measure('settings-content')).size, 'auto', 'forced colors uses native controls')
  assert.ok(await evaluate(`(() => { surface.className = 'overlay-scrollbar-thumb'; surface.style.color = 'CanvasText';
    const { backgroundColor, color } = getComputedStyle(surface); return backgroundColor === color })()`), 'forced colors: an overlay scrollbar has the color of text')
  console.log('PASS native two-axis drag, Classic 6px thumb/14px drag target, touch and forced colors')
}

app.whenReady().then(check).then(() => app.quit()).catch(error => { console.error(error); app.exit(1) })
