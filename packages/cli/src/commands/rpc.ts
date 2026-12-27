import { boundText } from "../frame/boundedText";
import type { Command } from "../frame/command";
import { readJsonObject } from "../frame/jsonInput";
import { redactSecrets, withoutUserOnlyAdvice } from "../frame/privacy";

export const rpc: Command = {
  name: "rpc",
  usage: "<method> ['<json params>'] [--stdin]",
  about: "call a gateway method directly",
  flags: [
    { name: "stdin", about: "read the parameters from stdin" },
    {
      name: "include-secrets",
      about: "print passwords and API keys as they are",
    },
    { name: "full", about: "print all of a long answer" },
  ],
  details:
    "For what has no command. The methods are those of the phone app; they can change between versions.",
  examples: [
    "gyll rpc gateway:ping",
    `gyll rpc terminal:resize '{"terminalId":"local-main","cols":160,"rows":40}'`,
  ],
  namesInstance: true,
  async run(args, context) {
    const [method, json] = args.positional("method", "json params?");
    const params =
      json !== undefined || args.has("stdin")
        ? await readJsonObject(json, context, "The parameters")
        : {};
    const answer = withoutUserOnlyAdvice(
      await (await context.gateway()).request(method!, params, 60_000),
    );
    const shown = args.has("include-secrets") ? answer : redactSecrets(answer);
    const { text, omittedBytes } = boundText(
      `${JSON.stringify(shown, null, 2)}\n`,
      args.has("full"),
    );
    return {
      text,
      notes: omittedBytes
        ? [
            "cut in the middle, so this is no valid JSON; all of it: --full or --json",
          ]
        : [],
      json: { result: shown },
    };
  },
};
