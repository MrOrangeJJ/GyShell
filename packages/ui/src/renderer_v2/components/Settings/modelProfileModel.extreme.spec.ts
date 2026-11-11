import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MODEL_PROFILE_KINDS,
  MODEL_ROLES,
  PROFILE_BINDABLE_ROLES,
  PROFILE_ROLE_MODEL_ID_FIELDS,
  REASONING_EFFORTS,
  applyModelSettingsChange,
  normalizeModelReasoning,
  profileEffortControl as sharedProfileEffortControl,
  resolveModelEndpoint,
  type ModelRole,
  type ReasoningEffort,
} from "@gyshell/shared";
import type { ModelDefinition } from "../../lib/ipcTypes";
import { en } from "../../translations/en";
import { zh } from "../../translations/zh";
import {
  asComposableProfile,
  asGlobalProfile,
  newProfile,
  profileEffortControl,
  profileRoleRow,
  selectProfileEffort,
  withRoleModel,
  type ModelProfile,
  type ProfileEffortControl,
} from "../../lib/modelProfileModel";

const runCase = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
  await fn();
  console.log(`PASS ${name}`);
};

const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const model = (id: string, rest: Partial<ModelDefinition> = {}): ModelDefinition => ({
  id,
  name: id,
  model: id,
  apiKey: "sk-test",
  maxTokens: 200000,
  apiType: "openai-chat",
  ...rest,
});

const CHAT_REASONING = { efforts: { off: "none", low: "low", medium: "medium", high: "high" }, defaultEffort: "medium" as const };
const ITEMS: ModelDefinition[] = [
  model("m-main", { reasoning: CHAT_REASONING }),
  model("m-plain"),
  model("m-nokey", { apiKey: "", reasoning: { efforts: { high: "high", max: "max" }, defaultEffort: "high" } }),
  model("m-blank-key", { apiKey: "  \t ", reasoning: CHAT_REASONING }),
  model("m-anth", {
    apiType: "anthropic-messages",
    reasoning: { efforts: { off: null, low: 1024, high: 8192 }, defaultEffort: "high" },
  }),
  // a section this API cannot use (budgets are Anthropic only): not a reasoning model
  model("m-junk-section", { reasoning: { efforts: { high: 4096 }, defaultEffort: "high" } }),
];

const globalProfile = (globalModelId: string, efforts?: ModelProfile["efforts"]): ModelProfile => ({
  id: "p",
  name: "P",
  kind: "global",
  globalModelId,
  ...(efforts ? { efforts } : {}),
});

const composable = (fields: Partial<ModelProfile>): ModelProfile => ({
  id: "p",
  name: "P",
  kind: "composable",
  globalModelId: "m-main",
  ...fields,
});

void (async () => {
  await runCase("an effort select offers the serving model's levels and shows the effort its calls run at", () => {
    const control = profileEffortControl(globalProfile("m-main", { main: "xhigh" }), ITEMS, "main");
    // xhigh is not offered: calls run at the next lower offered level
    assert.deepEqual(control, { options: ["off", "low", "medium", "high"], value: "high", modelId: "m-main" });
    assert.equal(profileEffortControl(globalProfile("m-main", { main: "minimal" }), ITEMS, "main")?.value, "low");
    assert.equal(profileEffortControl(globalProfile("m-main", { main: "off" }), ITEMS, "main")?.value, "off");
    // nothing stored: the model's default
    assert.equal(profileEffortControl(globalProfile("m-main"), ITEMS, "main")?.value, "medium");
    // a global profile has one effort for every role
    for (const role of MODEL_ROLES) {
      assert.deepEqual(profileEffortControl(globalProfile("m-main", { main: "low" }), ITEMS, role), { options: ["off", "low", "medium", "high"], value: "low", modelId: "m-main" }, role);
    }
    // a role effort left in a global profile is not read (normalization drops it)
    assert.equal(profileEffortControl(globalProfile("m-main", { main: "low", thinking: "high" }), ITEMS, "thinking")?.value, "low");
    // Anthropic levels with budgets
    assert.deepEqual(profileEffortControl(globalProfile("m-anth", { main: "medium" }), ITEMS, "main"), { options: ["off", "low", "high"], value: "high", modelId: "m-anth" });
    // no select: a main model without a section, with a section its API cannot use, or no main model at all
    for (const id of ["m-plain", "m-junk-section", "ghost", ""]) {
      for (const role of MODEL_ROLES) {
        assert.equal(profileEffortControl(globalProfile(id, { main: "high" }), ITEMS, role), undefined, `${id} ${role}`);
      }
    }
    assert.equal(profileEffortControl(globalProfile("m-main"), [], "main"), undefined);
  });

  await runCase("a composable profile: each role's select follows the model its calls use and the role's own effort", () => {
    const profile = composable({
      globalModelId: "m-plain",
      thinkingModelId: "m-anth",
      efforts: { main: "high", thinking: "max", compaction: "low" },
    });
    // main and action use m-plain: no reasoning section, no select
    assert.equal(profileEffortControl(profile, ITEMS, "main"), undefined);
    assert.equal(profileEffortControl(profile, ITEMS, "action"), undefined);
    // thinking uses m-anth at max -> high; compaction uses the thinking model at its own effort
    assert.deepEqual(profileEffortControl(profile, ITEMS, "thinking"), { options: ["off", "low", "high"], value: "high", modelId: "m-anth" });
    assert.deepEqual(profileEffortControl(profile, ITEMS, "compaction"), { options: ["off", "low", "high"], value: "low", modelId: "m-anth" });
    assert.deepEqual(profileRoleRow(profile, ITEMS, "compaction"), {
      selected: "",
      inheritsFrom: "thinking",
      noKey: false,
      effort: { options: ["off", "low", "high"], value: "low", modelId: "m-anth" },
    });
    // a role without an effort of its own runs at its model's default (not the main effort)
    const noRoleEffort = composable({ actionModelId: "m-anth", efforts: { main: "low" } });
    assert.equal(profileEffortControl(noRoleEffort, ITEMS, "action")?.value, "high");
    assert.equal(profileEffortControl(noRoleEffort, ITEMS, "main")?.value, "low");
  });

  await runCase("role rows: a model without a key is shown with a note and the inherited model serves; a deleted one shows the inherit option", () => {
    for (const noKey of ["m-nokey", "m-blank-key"]) {
      const profile = composable({ thinkingModelId: noKey, efforts: { thinking: "max" } });
      const row = profileRoleRow(profile, ITEMS, "thinking");
      assert.equal(row.selected, noKey, noKey);
      assert.equal(row.noKey, true, noKey);
      assert.equal(row.inheritsFrom, "main", noKey);
      // the main model serves the role, at the role's effort clamped to it
      assert.deepEqual(row.effort, { options: ["off", "low", "medium", "high"], value: "high", modelId: "m-main" }, noKey);
      // compaction then inherits main too (thinking has no model of its own)
      assert.equal(profileRoleRow(profile, ITEMS, "compaction").inheritsFrom, "main", noKey);
    }
    const ghost = profileRoleRow(composable({ actionModelId: "ghost" }), ITEMS, "action");
    assert.deepEqual(ghost, { selected: "", inheritsFrom: "main", noKey: false, effort: profileEffortControl(composable({}), ITEMS, "main") });
    const own = profileRoleRow(composable({ compactionModelId: "m-anth" }), ITEMS, "compaction");
    assert.equal(own.selected, "m-anth");
    assert.equal(own.noKey, false);
    assert.equal(own.effort?.modelId, "m-anth");
  });

  await runCase("property: selects and rows match an independent reading of the role chain and the clamp (8000 reads)", () => {
    const seed = 0x9f0_f11e;
    const rand = prng(seed);
    const pick = <T>(values: readonly T[]): T => values[Math.floor(rand() * values.length)];
    const keys = [undefined, "", "   ", "sk-x", " sk-y ", "sk-\u00e9"];
    const apiTypes = ["openai-chat", "openai-responses", "anthropic-messages"] as const;
    const randomSection = (apiType: string) => {
      if (rand() < 0.25) return undefined;
      const efforts: Record<string, unknown> = {};
      for (const level of REASONING_EFFORTS) {
        if (rand() < 0.5) efforts[level] = level === "off" && rand() < 0.5 ? null : apiType === "anthropic-messages" && rand() < 0.3 ? 2048 : level;
      }
      if (rand() < 0.1) efforts.high = 4096; // a budget: valid on Anthropic only
      return { efforts, defaultEffort: pick([...REASONING_EFFORTS, "bogus"]) };
    };
    let controls = 0;
    for (let i = 0; i < 2000; i += 1) {
      const items = Array.from({ length: 1 + Math.floor(rand() * 5) }, (_, n) => {
        const apiType = pick(apiTypes);
        return model(`m${n}`, { apiType, apiKey: pick(keys) as string | undefined, reasoning: randomSection(apiType) as never });
      });
      const ids = [undefined, "", "ghost", ...items.map((item) => item.id)];
      const kind = pick(MODEL_PROFILE_KINDS);
      const efforts: Record<string, unknown> = {};
      for (const role of MODEL_ROLES) if (rand() < 0.5) efforts[role] = pick([...REASONING_EFFORTS, "bogus"]);
      const profile: ModelProfile = { id: "p", name: "P", kind, globalModelId: pick(ids) ?? "", efforts: efforts as never };
      if (kind === "composable") {
        for (const role of PROFILE_BINDABLE_ROLES) {
          const id = pick(ids);
          if (id !== undefined) profile[PROFILE_ROLE_MODEL_ID_FIELDS[role]] = id;
        }
      }
      const label = `seed=${seed} i=${i} ${JSON.stringify({ profile, items })}`;

      // the oracle: written from the documented rules, not from the shared helpers
      const find = (id: string | undefined) => (id ? items.find((item) => item.id === id) : undefined);
      const hasKey = (item: ModelDefinition) => typeof item.apiKey === "string" && item.apiKey.trim().length > 0;
      const main = find(profile.globalModelId);
      const own = (id: string | undefined) => {
        const item = find(id);
        return item && hasKey(item) ? item : undefined;
      };
      const thinking = own(profile.thinkingModelId) ?? main;
      const serving: Record<ModelRole, ModelDefinition | undefined> = {
        main,
        action: own(profile.actionModelId) ?? main,
        thinking,
        compaction: own(profile.compactionModelId) ?? thinking,
      };
      for (const role of MODEL_ROLES) {
        const servingModel = main ? serving[role] : undefined;
        const section = servingModel ? normalizeModelReasoning(servingModel.reasoning, resolveModelEndpoint(servingModel).apiType) : undefined;
        const requestedRaw = (kind === "global" ? efforts.main : efforts[role]) as string | undefined;
        const requested = (REASONING_EFFORTS as readonly string[]).includes(requestedRaw ?? "") ? (requestedRaw as ReasoningEffort) : undefined;
        let expected: ProfileEffortControl | undefined;
        if (servingModel && section) {
          const offered = REASONING_EFFORTS.filter((level) => Object.prototype.hasOwnProperty.call(section.efforts, level));
          const want = requested ?? section.defaultEffort;
          const index = REASONING_EFFORTS.indexOf(want);
          const higher = REASONING_EFFORTS.slice(index).find((level) => offered.includes(level));
          const lower = REASONING_EFFORTS.slice(0, index).reverse().find((level) => offered.includes(level));
          expected = { options: offered, value: (higher ?? lower) as ReasoningEffort, modelId: servingModel.id };
          controls += 1;
        }
        assert.deepEqual(profileEffortControl(profile, items, role), expected, `${label} ${role}`);
      }
      if (kind === "composable") {
        for (const role of PROFILE_BINDABLE_ROLES) {
          const row = profileRoleRow(profile, items, role);
          const named = find(profile[PROFILE_ROLE_MODEL_ID_FIELDS[role]]);
          assert.equal(row.selected, named ? named.id : "", `${label} ${role}`);
          assert.equal(row.noKey, named !== undefined && !hasKey(named), `${label} ${role}`);
          const inheritsThinking = role === "compaction" && main !== undefined && own(profile.thinkingModelId) !== undefined;
          assert.equal(row.inheritsFrom, inheritsThinking ? "thinking" : "main", `${label} ${role}`);
          assert.deepEqual(row.effort, profileEffortControl(profile, items, role), `${label} ${role}`);
        }
      }
    }
    assert.ok(controls > 1500, `selects shown: ${controls}`);
  });

  await runCase("picking in a select: the shown level writes nothing, any other level is stored as chosen for the role", async () => {
    const calls: Array<[string, ModelRole, ReasoningEffort]> = [];
    const store = {
      async setProfileEffort(profileId: string, role: ModelRole, effort: ReasoningEffort) {
        calls.push([profileId, role, effort]);
      },
    };
    // stored xhigh, shown as high (clamped): picking high again must keep xhigh
    const control = profileEffortControl(globalProfile("m-main", { main: "xhigh" }), ITEMS, "main") as ProfileEffortControl;
    await selectProfileEffort(store, "p", "main", control, "high");
    assert.deepEqual(calls, []);
    await selectProfileEffort(store, "p", "main", control, "low");
    await selectProfileEffort(store, "p2", "thinking", control, "off");
    assert.deepEqual(calls, [["p", "main", "low"], ["p2", "thinking", "off"]]);
    // a failed write is reported to the caller
    const failing = { setProfileEffort: () => Promise.reject(new Error("write failed")) };
    await assert.rejects(selectProfileEffort(failing, "p", "main", control, "low"), /write failed/);
    // the shown level resolves without touching the store
    let touched = false;
    await selectProfileEffort({ setProfileEffort: () => ((touched = true), Promise.resolve()) }, "p", "main", control, control.value);
    assert.equal(touched, false);
  });

  await runCase("the chat switch and the cards read and write efforts through the same helpers (source check)", () => {
    // the select is the shared one, which the phone and the CLI's profile summary read too
    assert.equal(profileEffortControl, sharedProfileEffortControl);
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const flat = (file: string) => readFileSync(path.resolve(dir, file), "utf8").replace(/\s+/g, " ");
    const chat = flat("../Chat/ChatPanel.tsx");
    const cards = flat("ModelProfileCards.tsx");
    for (const [name, source] of [["ChatPanel", chat], ["ModelProfileCards", cards]] as const) {
      assert.ok(source.includes("profileEffortControl("), `${name} reads the select with profileEffortControl`);
      assert.ok(source.includes("selectProfileEffort("), `${name} writes with selectProfileEffort`);
      assert.equal(/\.setProfileEffort\(/.test(source), false, `${name} never writes past the no-op rule`);
    }
    // chat: the shown profile's main effort; hidden without a select; disabled exactly when the profile selector is
    for (const expected of [
      "const shownProfile = profiles.find((p) => p.id === profileSelectorValue);",
      'const mainEffort = shownProfile ? profileEffortControl( shownProfile, store.settings?.models.items ?? [], "main", ) : undefined;',
      "{shownProfile && mainEffort && (",
      'shownProfile?.kind === "global" ? t.chat.effortTooltips.global : t.chat.effortTooltips.composable;',
      // each level by the model's own name of it, else the standard one
      "options={mainEffort.options.map((level) => ({ value: level, label: reasoningLevelLabel( mainEffort.names, level, t.chat.effortLevels, ), }))}",
      // the pill (128px at most) cuts a long name short: the hover text starts with the model's whole name of the level
      "const effortName = mainEffort?.names && Object.prototype.hasOwnProperty.call(mainEffort.names, mainEffort.value) ? mainEffort.names[mainEffort.value] : undefined;",
      "const effortTitle = effortName ? `${effortName}\\n${effortTooltip}` : effortTooltip;",
    ]) {
      assert.equal(chat.split(expected).length - 1, 1, `ChatPanel: ${expected}`);
    }
    assert.equal(chat.split("title={effortTitle}").length - 1, 2, "the pill and its select show the hover text");
    assert.equal(chat.includes("title={effortTooltip}"), false);
    assert.equal(chat.split("disabled={profileSelectorDisabled}").length - 1, 2, "both selects use the same disabled rule");
    // a mousedown on a footer pill is not an outside click for its own select (the pill's click toggles it)
    for (const [pill, select] of [["profilePillRef", "profileSelectRef"], ["effortPillRef", "effortSelectRef"]]) {
      assert.equal(chat.split(`ref={${pill}}`).length - 1, 1, `ChatPanel: ${pill} on its pill`);
      assert.equal(chat.split(`ref={${select}} toggleArea={${pill}}`).length - 1, 1, `ChatPanel: ${select} toggleArea`);
    }
    // the card's active-profile button: named with its profile, pressed when it is the active one
    for (const expected of [
      // (cardName: a stored name that is not a string reads as none, so the card still renders)
      "const name = cardName(profile.name); const activeLabel = name ? t.settings.profileActiveFor(name) : t.settings.profileActive;",
      "aria-pressed={props.isActive} aria-label={activeLabel} title={activeLabel}",
      // and its delete button, named with its profile too
      "const deleteLabel = name ? t.settings.deleteProfileFor(name) : t.common.delete;",
      "disabled={!props.canDelete} title={deleteLabel} aria-label={deleteLabel}",
      // the kind chooser: the first kind takes the focus, Tab wraps inside, the focus goes back on close
      "firstKindRef.current?.focus(); return () => { if (opener?.isConnected) opener.focus(); }; }, [open]);",
      "if (event.shiftKey && (!inside || focused === first)) { event.preventDefault(); last.focus(); } else if (!event.shiftKey && (!inside || focused === last)) { event.preventDefault(); first.focus(); }",
      "ref={index === 0 ? firstKindRef : undefined}",
      // only a press that starts on the backdrop closes it, and the press does not take the focus going back
      "if (event.target !== event.currentTarget) return; event.preventDefault(); onClose(); }}",
    ]) {
      assert.equal(cards.split(expected).length - 1, 1, `ModelProfileCards: ${expected}`);
    }
    // the backdrop has no click handler (a press from the card ends there); only the close button closes on click
    assert.equal(cards.split("onClick={props.onClose}").length - 1, 1, "ModelProfileCards: one onClick={props.onClose}");
    assert.equal(cards.includes("t.common.delete}"), false, "ModelProfileCards: no delete button named only Delete");
    assert.equal(chat.split("const profileSelectorDisabled = Boolean( activeSession?.isSessionBusy && lockedProfileId, );").length - 1, 1);
  });

  await runCase("a profile stored without a string name: the real card renders, and its buttons use the plain names", () => {
    // settings normalization keeps a stored name as it is; the card is bundled with its imports (styles as empty
    // modules, no window) from stdin, so nothing is written, and rendered to markup
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const bundle = spawnSync(
      path.resolve(dir, "../../../../../../node_modules/.bin/esbuild"),
      [
        "--bundle",
        "--loader=tsx",
        "--sourcefile=profileCardEntry.tsx",
        "--platform=node",
        "--format=cjs",
        "--loader:.scss=empty",
        '--define:process.env.NODE_ENV="production"',
        "--define:window=undefined",
        "--jsx=automatic",
        "--log-level=error",
      ],
      {
        cwd: dir,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        input: [
          `import * as React from "react";`,
          `import { renderToStaticMarkup } from "react-dom/server";`,
          `import { ModelProfileCard } from "./ModelProfileCards";`,
          `export const renderCard = (props: any) => renderToStaticMarkup(React.createElement(ModelProfileCard, props));`,
        ].join("\n"),
      },
    );
    assert.equal(bundle.status, 0, `bundle the profile card: ${bundle.error ?? bundle.stderr}`);
    const cjs: { exports: { renderCard?: (props: unknown) => string } } = { exports: {} };
    new Function("module", "exports", "require", bundle.stdout)(cjs, cjs.exports, createRequire(import.meta.url));
    const renderCard = cjs.exports.renderCard;
    assert.equal(typeof renderCard, "function");

    const buttonsOf = (profile: Record<string, unknown>, t = en) => {
      const store = { i18n: { t }, saveProfile: async () => {}, setActiveProfile: async () => {}, setProfileEffort: async () => {} };
      const html = renderCard!({ store, profile, items: ITEMS, isActive: false, canDelete: true, onDelete() {}, onChangeToGlobal() {} });
      const button = (className: string) => {
        const tag = new RegExp(`<button[^>]*class="${className}[^"]*"[^>]*>`).exec(html)?.[0];
        assert.ok(tag, `${className} rendered for ${JSON.stringify(profile.name)}`);
        const attr = (key: string) => new RegExp(`\\s${key}="([^"]*)"`).exec(tag)?.[1];
        assert.equal(attr("title"), attr("aria-label"), `${className}: title and name agree`);
        return attr("aria-label");
      };
      return { active: button("radio-check"), delete: button("icon-btn-sm danger profile-delete-btn") };
    };
    for (const kind of MODEL_PROFILE_KINDS) {
      // odd role model ids too: the role rows read them through the shared helpers
      const stored = { id: "p", kind, globalModelId: "m-main", actionModelId: 5, compactionModelId: {} };
      assert.deepEqual(buttonsOf({ ...stored, name: " Haiku 4.5 " }), {
        active: en.settings.profileActiveFor("Haiku 4.5"),
        delete: en.settings.deleteProfileFor("Haiku 4.5"),
      });
      const missing = [{}, { name: undefined }, { name: null }, { name: 7 }, { name: true }, { name: "" }, { name: "   " }];
      for (const name of missing) {
        assert.deepEqual(buttonsOf({ ...stored, ...name }), { active: en.settings.profileActive, delete: en.common.delete }, `${kind} ${JSON.stringify(name)}`);
      }
      assert.deepEqual(buttonsOf({ ...stored, name: 7 }, zh), { active: zh.settings.profileActive, delete: zh.common.delete });
    }
    // the card's effort select shows the model's own name of a level, else the standard one
    const effortTrigger = (items: ModelDefinition[], efforts?: ModelProfile["efforts"]) => {
      const store = { i18n: { t: en }, saveProfile: async () => {}, setActiveProfile: async () => {}, setProfileEffort: async () => {} };
      const html = renderCard!({ store, profile: globalProfile("m-main", efforts), items, isActive: false, canDelete: true, onDelete() {}, onChangeToGlobal() {} });
      // the trigger is named "<role> <Effort>: <the level shown>"
      const labels = [...html.matchAll(new RegExp(` ${en.settings.profileEffort}: ([^"]*)"`, "g"))].map((m) => m[1]);
      assert.equal(labels.length, 1, `one effort select: ${labels.join(" | ")}`);
      // the 76px column cuts a long name short; the trigger's hover text is the whole of it
      const hover = [...html.matchAll(new RegExp(` ${en.settings.profileEffort}: [^"]*"[^>]*? title="([^"]*)"`, "g"))].map((m) => m[1]);
      assert.deepEqual(hover, labels, "hover text of the effort select");
      return labels[0];
    };
    const named = ITEMS.map((item) =>
      item.id === "m-main" ? { ...item, reasoning: { ...CHAT_REASONING, names: { medium: "Balanced", high: "Extended Deep Reasoning" } } } : item,
    ) as ModelDefinition[];
    assert.equal(effortTrigger(ITEMS), en.chat.effortLevels.medium, "standard name");
    assert.equal(effortTrigger(named), "Balanced", "the model's name of the default level");
    assert.equal(effortTrigger(named, { main: "high" }), "Extended Deep Reasoning", "the model's name of the stored level");
    assert.equal(effortTrigger(named, { main: "low" }), en.chat.effortLevels.low, "a level it does not name");
  });

  await runCase("a new profile: the kind picked, the first model with an API key, no efforts and no role models", () => {
    for (const kind of MODEL_PROFILE_KINDS) {
      const created = newProfile(kind, ITEMS, "new-id", "New");
      assert.deepEqual(created, { id: "new-id", name: "New", kind, globalModelId: "m-main" }, kind);
    }
    // models without a key are skipped (a key of only whitespace is none); none with a key: the first model; none: ""
    const noKeys = [ITEMS[2], ITEMS[3]];
    assert.equal(newProfile("global", [ITEMS[2], ITEMS[3], ITEMS[4]], "a", "A").globalModelId, "m-anth");
    assert.equal(newProfile("global", noKeys, "a", "A").globalModelId, "m-nokey");
    assert.equal(newProfile("composable", [], "a", "A").globalModelId, "");
    // a new profile asks for no effort: its model's default applies
    assert.equal(profileEffortControl(newProfile("global", ITEMS, "a", "A"), ITEMS, "main")?.value, "medium");
  });

  await runCase("changing the kind: to global drops the role models and role efforts; to composable keeps the model and effort as the Global row", () => {
    const roleEfforts = { main: "high", action: "low", thinking: "off", compaction: "max" } as const;
    const stored = composable({ actionModelId: "m-anth", thinkingModelId: "m-anth", compactionModelId: "m-plain", efforts: roleEfforts });
    const frozen = JSON.stringify(stored);
    const lists = { items: ITEMS, profiles: [stored], activeProfileId: "p" };

    const asGlobal = asGlobalProfile(stored);
    assert.equal(asGlobal.kind, "global");
    for (const role of PROFILE_BINDABLE_ROLES) assert.equal(PROFILE_ROLE_MODEL_ID_FIELDS[role] in asGlobal, false, role);
    // saved through the store's change: only the main effort is kept, as settings normalization stores it
    const afterGlobal = applyModelSettingsChange(lists, { type: "upsertProfile", profile: asGlobal }).profiles[0];
    assert.deepEqual(afterGlobal, { id: "p", name: "P", kind: "global", globalModelId: "m-main", efforts: { main: "high" } });
    for (const role of MODEL_ROLES) {
      assert.equal(profileEffortControl(afterGlobal, ITEMS, role)?.value, "high", `${role} runs at the one effort`);
      assert.equal(profileEffortControl(afterGlobal, ITEMS, role)?.modelId, "m-main", role);
    }
    // a global profile has no role effort to set
    assert.throws(() =>
      applyModelSettingsChange({ ...lists, profiles: [afterGlobal] }, { type: "setProfileEffort", profileId: "p", role: "thinking", effort: "low" }),
    );

    const back = asComposableProfile(afterGlobal);
    // only the kind changes: the model and the effort go with the profile, whatever the write path keeps
    assert.deepEqual(back, { ...afterGlobal, kind: "composable" });
    const afterComposable = applyModelSettingsChange({ ...lists, profiles: [afterGlobal] }, { type: "upsertProfile", profile: back }).profiles[0];
    assert.deepEqual(afterComposable, { id: "p", name: "P", kind: "composable", globalModelId: "m-main", efforts: { main: "high" } });
    assert.deepEqual(profileEffortControl(afterComposable, ITEMS, "main"), profileEffortControl(afterGlobal, ITEMS, "main"), "the Global row keeps model and effort");
    for (const role of PROFILE_BINDABLE_ROLES) {
      const row = profileRoleRow(afterComposable, ITEMS, role);
      assert.equal(row.selected, "", `${role} uses the global model`);
      assert.equal(row.effort?.modelId, "m-main", role);
    }
    // nothing was mutated
    assert.equal(JSON.stringify(stored), frozen);
  });

  await runCase("binding a role model: the field of the role is set, or removed for the inherit option; the input is kept", () => {
    assert.deepEqual(
      Object.fromEntries(PROFILE_BINDABLE_ROLES.map((role) => [role, PROFILE_ROLE_MODEL_ID_FIELDS[role]])),
      { action: "actionModelId", thinking: "thinkingModelId", compaction: "compactionModelId" },
    );
    assert.deepEqual([...PROFILE_BINDABLE_ROLES], ["action", "thinking", "compaction"]);
    const base = composable({ thinkingModelId: "m-anth" });
    for (const role of PROFILE_BINDABLE_ROLES) {
      const bound = withRoleModel(base, role, "m-plain");
      assert.equal(bound[PROFILE_ROLE_MODEL_ID_FIELDS[role]], "m-plain", role);
      const cleared = withRoleModel(bound, role, "");
      assert.equal(PROFILE_ROLE_MODEL_ID_FIELDS[role] in cleared, false, role);
      for (const other of PROFILE_BINDABLE_ROLES) {
        if (other !== role) assert.equal(cleared[PROFILE_ROLE_MODEL_ID_FIELDS[other]], base[PROFILE_ROLE_MODEL_ID_FIELDS[other]], `${role} keeps ${other}`);
      }
    }
    assert.equal(base.thinkingModelId, "m-anth");
    assert.equal("actionModelId" in base, false);
  });

  await runCase("texts: both kinds, their descriptions, the role labels, the no-key notes and the chat tooltips exist in en and zh", () => {
    for (const translations of [en, zh]) {
      assert.deepEqual(Object.keys(translations.settings.profileKinds).sort(), [...MODEL_PROFILE_KINDS].sort());
      assert.deepEqual(Object.keys(translations.settings.profileKindDescriptions).sort(), [...MODEL_PROFILE_KINDS].sort());
      assert.deepEqual(Object.keys(translations.settings.profileRoles), [...MODEL_ROLES]);
      assert.deepEqual(Object.keys(translations.settings.profileRoleNoKey).sort(), ["main", "thinking"]);
      for (const text of [
        ...Object.values(translations.settings.profileKinds),
        ...Object.values(translations.settings.profileKindDescriptions),
        ...Object.values(translations.settings.profileRoles),
        ...Object.values(translations.settings.profileRoleNoKey),
        translations.settings.profileKind,
        translations.settings.profileUseGlobalModel,
        translations.settings.profileUseThinkingModel,
        translations.settings.profileChangeToGlobalTitle,
        translations.settings.profileChangeToGlobalMessage,
        translations.settings.profileChangeToGlobalConfirm,
        translations.settings.newProfile,
        translations.settings.profileActive,
        translations.chat.effortTooltips.global,
        translations.chat.effortTooltips.composable,
      ]) {
        assert.equal(typeof text, "string");
        assert.ok(text.trim().length > 0, text);
      }
      assert.notEqual(translations.chat.effortTooltips.global, translations.chat.effortTooltips.composable);
      // each card's active-profile button is named with its profile
      const named = translations.settings.profileActiveFor("Haiku 4.5");
      assert.ok(named.startsWith(translations.settings.profileActive) && named.endsWith("Haiku 4.5"), named);
      // and its delete button
      const deleteNamed = translations.settings.deleteProfileFor("Haiku 4.5");
      assert.ok(deleteNamed.startsWith(translations.common.delete) && deleteNamed.endsWith("Haiku 4.5"), deleteNamed);
      // the standard chat labels (the profile cards' effort selects use them too) stay short: the chat footer's
      // effort switch is sized by its text, and a card's effort column is 76px (settings.scss --profile-effort-w);
      // a model's own name of a level may be longer and is cut short there, with the whole name as hover text
      for (const level of REASONING_EFFORTS) assert.ok(translations.chat.effortLevels[level].length <= 6, level);
    }
    assert.equal(en.chat.effortTooltips.global, "Effort for every call");
    assert.equal(en.chat.effortTooltips.composable, "Effort of the global model. Set other roles on the profile card.");
  });
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
