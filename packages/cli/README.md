# `@gyshell/cli-core`

`gyll`: GyShell's terminal tabs and agent for other agents, through their bash tool.

- `src/program.ts`: the commands and how words lead to one; `src/index.ts` runs one and writes its answer.
- `src/commands/`: one module per subject. A command returns an `Answer`: text for stdout, notes for stderr, the same as
  JSON, and an exit code. It never writes by itself.
- `src/frame/`: what all commands share: arguments, address, gateway client, stdin, bounded output, redaction.
- `src/help.ts`: help texts, made from the command definitions.
- `skill/`: the skill for agents. The builds of `gyll` and of the desktop app embed it. A change raises `metadata.version`
  in `SKILL.md` to the version of GyShell it comes with.
- `src/skill/`: writes that skill into a skills folder (`gyll skill install`, and the desktop app).

The gateway operations behind it are in `packages/backend/src/services/Gateway/webSocket/remoteControlOperations.ts`, their
answers in `packages/shared/src/gatewayContract.ts`. Rules for changes: stdout holds only the result; an error says what to
do next; a call never blocks longer than its wait; every example in the skill must run as printed.
