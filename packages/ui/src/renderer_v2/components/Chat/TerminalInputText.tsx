import React from 'react'
import {
  isLineEndKey,
  revealHiddenCharacters,
  splitTerminalInput,
} from '@gyshell/shared'
import type { ToolCallLabels } from './commandPresentation'

/** Input for a terminal as it will arrive: keys drawn as keys, each line on its own, hidden characters written out. */
export const TerminalInputText: React.FC<{
  input: string
  labels: ToolCallLabels
}> = ({ input, labels }) => (
  <>
    {splitTerminalInput(input).map((part, index, parts) => {
      if ('text' in part) {
        return (
          <React.Fragment key={index}>
            {revealHiddenCharacters(part.text)}
          </React.Fragment>
        )
      }
      const name = labels.keys.names[part.key] ?? part.key
      return (
        <React.Fragment key={index}>
          <kbd className="terminal-key" role="img" aria-label={labels.keys.key(name)}>
            {isLineEndKey(part.key) ? `⏎ ${name}` : name}
          </kbd>
          {isLineEndKey(part.key) && index < parts.length - 1 ? '\n' : null}
        </React.Fragment>
      )
    })}
  </>
)
