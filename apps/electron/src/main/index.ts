import { app, dialog } from 'electron'
import { startElectronMain } from '../../../../packages/electron/src/main/startElectronMain'

// A startup failure before the window opens (a settings file that cannot be read, say) would leave a process with no
// window that holds the app's locks, so every later launch would quit at once: say why and exit instead. A JSON
// parse error's message is not shown or logged: it can quote the file, which may hold an API key. Only where it was
// thrown is logged. Any other error is logged in full.
startElectronMain().catch((error: unknown) => {
  if (error instanceof SyntaxError) {
    const frames = (error.stack ?? '').split('\n').filter((line) => /^\s+at /.test(line))
    const summary = '[Main] GyShell cannot start: a settings file is not valid JSON (SyntaxError).'
    console.error([summary, ...frames].join('\n'))
  } else {
    console.error('[Main] GyShell cannot start:', error)
  }
  const reason =
    error instanceof SyntaxError
      ? `A settings file in ${app.getPath('userData')} is not valid JSON, so it cannot be read. ` +
        'Fix it or move it away, then start GyShell again.'
      : error instanceof Error
        ? error.message
        : String(error)
  dialog.showErrorBox('GyShell cannot start', reason)
  app.exit(1)
})
