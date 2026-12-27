import vm from 'node:vm'

const MAX_SOURCE_LENGTH = 1000
/** For one batch of lines; an ordinary pattern needs a few milliseconds. */
const BATCH_TIMEOUT_MS = 200
const BATCH_CHARACTERS = 512 * 1024

const MATCH_SCRIPT = new vm.Script(
  "text.split('\\n').some((line) => pattern.test(line))"
)
const COMPILE_SCRIPT = new vm.Script('var pattern = new RegExp(source)')

export class LinePatternError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LinePatternError'
  }
}

/**
 * A regular expression that a client wrote, tested against the lines of a text. Some expressions take forever on some
 * lines, and JavaScript cannot interrupt one: it runs where V8 can end it, so that it never holds up every tab.
 */
export class LinePattern {
  private readonly context: vm.Context

  constructor(readonly source: string) {
    if (source.length > MAX_SOURCE_LENGTH) {
      throw new LinePatternError(`it is longer than ${MAX_SOURCE_LENGTH} characters`)
    }
    this.context = vm.createContext({ source, text: '' })
    this.run(COMPILE_SCRIPT)
  }

  matches(text: string): boolean {
    for (let start = 0; start <= text.length; ) {
      const lineEnd = text.indexOf('\n', start + BATCH_CHARACTERS)
      const end = lineEnd === -1 ? text.length : lineEnd
      this.context.text = text.slice(start, end)
      if (this.run(MATCH_SCRIPT) === true) return true
      start = end + 1
    }
    return false
  }

  private run(script: vm.Script): unknown {
    try {
      return script.runInContext(this.context, { timeout: BATCH_TIMEOUT_MS })
    } catch (error) {
      const { code, message } = error as { code?: string; message?: string }
      throw new LinePatternError(
        code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
          ? 'it takes too long on this text; write it without nested repetitions such as (a+)+'
          : String(message)
      )
    }
  }
}
