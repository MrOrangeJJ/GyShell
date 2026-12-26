/**
 * Structure of services/agent: collaborators never import the facade or the wiring, no import cycle exists (type
 * imports included), state lives only in objects, and the graph keeps its node names and channels, which checkpoints
 * and logs refer to.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { AgentService_v2 } from "../AgentService_v2";

const runCase = (name: string, fn: () => void): void => {
  fn();
  console.log(`PASS ${name}`);
};

const agentDir = path.dirname(fileURLToPath(import.meta.url));
const facade = path.resolve(agentDir, "../AgentService_v2");
const wiring = path.join(agentDir, "agentCore");

const sourceFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.ts$/.test(entry.name) && !/\.spec\.ts$/.test(entry.name)
      ? [full]
      : [];
  });

/** Modules (without extension) a source imports by relative path, type imports and re-exports included */
const relativeImports = (file: string, source: string): string[] =>
  ts
    .preProcessFile(source, true, true)
    .importedFiles.map((imported) => imported.fileName)
    .filter((specifier) => specifier.startsWith("."))
    .map((specifier) =>
      path.resolve(path.dirname(file), specifier.replace(/\.[jt]s$/, "")),
    );

const findCycle = (
  graph: ReadonlyMap<string, readonly string[]>,
): string[] | null => {
  const done = new Set<string>();
  const visit = (module: string, trail: string[]): string[] | null => {
    const at = trail.indexOf(module);
    if (at >= 0) return [...trail.slice(at), module];
    if (done.has(module)) return null;
    for (const next of graph.get(module) ?? []) {
      const cycle = visit(next, [...trail, module]);
      if (cycle) return cycle;
    }
    done.add(module);
    return null;
  };
  for (const module of graph.keys()) {
    const cycle = visit(module, []);
    if (cycle) return cycle;
  }
  return null;
};

const imports = new Map(
  sourceFiles(agentDir).map((file) => [
    file.replace(/\.ts$/, ""),
    relativeImports(file, fs.readFileSync(file, "utf8")),
  ]),
);

runCase(
  "no agent module imports the facade, and only the facade imports the wiring",
  () => {
    assert.ok(
      imports.size > 40,
      `the whole directory is scanned (${imports.size} modules)`,
    );
    for (const [module, imported] of imports) {
      const name = path.relative(agentDir, module);
      assert.equal(
        imported.includes(facade),
        false,
        `${name} imports AgentService_v2`,
      );
      assert.equal(
        imported.includes(wiring),
        false,
        `${name} imports agentCore`,
      );
    }
    assert.ok(
      relativeImports(
        `${facade}.ts`,
        fs.readFileSync(`${facade}.ts`, "utf8"),
      ).includes(wiring),
      "control: the scan sees a real import",
    );
  },
);

runCase("agent modules import each other without a cycle", () => {
  const modules = new Set(imports.keys());
  const graph = new Map(
    [...imports].map(([module, imported]) => [
      module,
      imported.filter((target) => modules.has(target)),
    ]),
  );
  assert.ok(
    [...graph.values()].flat().length > 100,
    "control: the modules do import each other",
  );
  assert.deepEqual(
    findCycle(graph)?.map((module) => path.relative(agentDir, module)) ?? null,
    null,
  );

  assert.deepEqual(
    findCycle(
      new Map([
        ["a", ["b"]],
        ["b", ["c"]],
        ["c", ["b"]],
      ]),
    ),
    ["b", "c", "b"],
    "control: a cycle is found",
  );
  assert.deepEqual(
    relativeImports(
      "/x/y.ts",
      `import type { A } from "./a";\nexport type { B } from "../b";\nimport "node:fs";\nimport { C } from "./c.ts";`,
    ),
    ["/x/a", "/b", "/x/c"],
    "control: type imports and re-exports count",
  );
});

/** The value behind type-only wrappers: `{} as T`, `<T>{}`, `{} satisfies T`, `({})`, `x!` */
const unwrap = (node: ts.Expression): ts.Expression =>
  ts.isAsExpression(node) ||
  ts.isTypeAssertionExpression(node) ||
  ts.isSatisfiesExpression(node) ||
  ts.isParenthesizedExpression(node) ||
  ts.isNonNullExpression(node)
    ? unwrap(node.expression)
    : node;

/** A new empty collection: the start of something that is filled later. */
const isEmptyCollection = (
  value: ts.Expression,
  file: ts.SourceFile,
): boolean => {
  const node = unwrap(value);
  return (
    (ts.isNewExpression(node) &&
      /^(Weak)?(Map|Set)$/.test(node.expression.getText(file)) &&
      !node.arguments?.length) ||
    (ts.isArrayLiteralExpression(node) && node.elements.length === 0) ||
    (ts.isObjectLiteralExpression(node) && node.properties.length === 0)
  );
};

/** Whether the function gives its caller a closure: returns a function, or an object or RunnableLambda that holds one. */
const returnsClosure = (fn: ts.FunctionLikeDeclaration): boolean => {
  const holdsFunction = (value: ts.Expression): boolean => {
    const node = unwrap(value);
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return true;
    // a graph node; any other call may just use the callback it is given
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === "RunnableLambda"
    ) {
      return node.arguments.some(holdsFunction);
    }
    return (
      ts.isObjectLiteralExpression(node) &&
      node.properties.some(
        (property) =>
          ts.isMethodDeclaration(property) ||
          (ts.isPropertyAssignment(property) &&
            holdsFunction(property.initializer)),
      )
    );
  };
  if (!fn.body) return false;
  if (!ts.isBlock(fn.body)) return holdsFunction(fn.body);
  let found = false;
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
    if (ts.isReturnStatement(node) && node.expression)
      found ||= holdsFunction(node.expression);
    node.forEachChild(visit);
  };
  fn.body.forEachChild(visit);
  return found;
};

/**
 * Variables and collections that outlive a call although no instance owns them: in module scope, in a static field, or
 * in the body of a module-level factory: it runs once, at wiring, and its closures live as long as the agent. A method
 * that returns a callback is not one: the callback belongs to that call.
 */
const findStateOutsideObjects = (source: string): string[] => {
  const file = ts.createSourceFile(
    "x.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  const found: string[] = [];
  const visit = (node: ts.Node, kept: boolean): void => {
    if (ts.isPropertyDeclaration(node)) {
      const isStatic = node.modifiers?.some(
        (m) => m.kind === ts.SyntaxKind.StaticKeyword,
      );
      const isReadonly = node.modifiers?.some(
        (m) => m.kind === ts.SyntaxKind.ReadonlyKeyword,
      );
      if (
        isStatic &&
        (!isReadonly ||
          (node.initializer && isEmptyCollection(node.initializer, file)))
      ) {
        found.push(node.getText(file));
      }
      return;
    }
    if (ts.isFunctionLike(node)) {
      const factory =
        "body" in node &&
        !ts.isClassElement(node) &&
        (/^create[A-Z]/.test(node.name?.getText(file) ?? "") ||
          returnsClosure(node as ts.FunctionLikeDeclaration));
      node.forEachChild((child) => visit(child, factory));
      return;
    }
    if (
      kept &&
      ts.isVariableDeclarationList(node) &&
      !(node.flags & ts.NodeFlags.Const)
    ) {
      found.push(node.getText(file));
    } else if (
      kept &&
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      isEmptyCollection(node.initializer, file)
    ) {
      found.push(node.getText(file));
    }
    node.forEachChild((child) => visit(child, kept));
  };
  visit(file, true);
  return found;
};

runCase("no agent module keeps state outside an object", () => {
  // The residue check of runScope.extreme.spec.ts walks objects; it cannot look into a closure or a module.
  for (const file of sourceFiles(agentDir)) {
    assert.deepEqual(
      findStateOutsideObjects(fs.readFileSync(file, "utf8")),
      [],
      `${path.relative(agentDir, file)}: per-run state belongs to AgentRunScope, other state to a class`,
    );
  }

  for (const kept of [
    "const byRun = new Map<string, number>();",
    "let last: string | null = null;",
    "function createNode(ports) { const seen = new Set(); return () => seen; }",
    "export function createNode(ports) { let count = 0; return () => ++count; }",
    "const queue: string[] = [];",
    "const claims = {} as Record<string, number>;",
    "class A { private static readonly claims = new Map(); }",
    "class A { static last = 0; }",
    "export const createNode = (ports) => { const seen = new Set(); return () => seen; };",
    "const nodeOf = (ports) => { let count = 0; return RunnableLambda.from(async () => ++count); };",
    "function handlers() { const seen = new Map(); return { get: () => seen }; }",
  ]) {
    assert.equal(findStateOutsideObjects(kept).length, 1, `control: ${kept}`);
  }
  for (const allowed of [
    "const names = new Set(['a']);",
    "class A { private readonly byRun = new Map<string, number>(); }",
    "class A { private static readonly LIMIT = 5; }",
    "class A { take() { const taken = []; return { commit: () => taken.length }; } }",
    "function fit(max) { let size = max; return build({ make: () => size }); }",
    "function collect(list) { const out = []; list.forEach((x) => out.push(x)); return out; }",
    "function sum(list) { let total = 0; const seen = new Set(); return total; }",
    "function createNode(ports) { return () => { let step = 0; const seen = new Set(); return step; }; }",
  ]) {
    assert.deepEqual(
      findStateOutsideObjects(allowed),
      [],
      `control: ${allowed}`,
    );
  }
});

runCase("the graph keeps its node names and its channels", () => {
  const agent = new AgentService_v2(
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  const { nodes, channels } = (agent as any).core.graph.compiled;
  const nodeNames = [
    "__start__",
    "batch_toolcall_executor",
    "command_tools",
    "file_tools",
    "final_output",
    "flush_tool_supplements",
    "mcp_tools",
    "model_request",
    "parallel_tools",
    "read_file",
    "startup_message_builder",
    "task_completion_guard",
    "token_pruner_runtime",
    "tools",
  ];
  assert.deepEqual(Object.keys(nodes).sort(), nodeNames);
  // LangGraph adds one channel per branch target; the others are the state
  const state = Object.keys(channels).filter(
    (name) =>
      !name.startsWith("branch:") &&
      !name.startsWith("__") &&
      !nodeNames.includes(name),
  );
  assert.deepEqual(state.sort(), [
    "completionGuardDecision",
    "execCommandActionModelEnabled",
    "firstTurnThinkingModelEnabled",
    "loopGuardEnabled",
    "messages",
    "modelRequestPassCount",
    "pendingToolCalls",
    "pendingToolSupplementMessages",
    "physicalRunId",
    "runtimeThinkingCorrectionEnabled",
    "sessionId",
    "startup_input",
    "startup_mode",
    "taskFinishGuardEnabled",
    "token_state",
    "writeStdinActionModelEnabled",
  ]);
});

console.log("All agent structure tests passed.");
