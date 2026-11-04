import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MobileI18nProvider } from "../../i18n/provider";
import type { GatewayProfileSummary } from "../../types";
import { ComposerBar } from "./ComposerBar";

function assertEqual<T>(actual: T, expected: T, message: string): void {
  if (actual !== expected) {
    throw new Error(
      `${message}. expected=${String(expected)} actual=${String(actual)}`,
    );
  }
}

function assertDeepEqual(actual: unknown, expected: unknown, message: string): void {
  const actualJson = JSON.stringify(actual);
  const expectedJson = JSON.stringify(expected);
  if (actualJson !== expectedJson) {
    throw new Error(`${message}. expected=${expectedJson} actual=${actualJson}`);
  }
}

function runCase(name: string, fn: () => void): void {
  fn();
  console.log(`PASS ${name}`);
}

let storedLocale: string | null = null;
if (typeof window === "undefined") {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      navigator: { language: "en" },
      localStorage: {
        getItem: () => storedLocale,
        setItem: () => undefined,
      },
    },
  });
}

const PROFILES: GatewayProfileSummary[] = [
  {
    id: "p-global",
    name: "Global",
    globalModelId: "m-chat",
    kind: "global",
    effort: "high",
    effortOptions: ["off", "low", "medium", "high"],
  },
  {
    id: "p-mix",
    name: "Mix",
    globalModelId: "m-anth",
    kind: "composable",
    effort: "low",
    effortOptions: ["off", "low", "high"],
  },
  { id: "p-plain", name: "Plain", globalModelId: "m-plain", kind: "composable" },
  // what a 2.0.0 backend lists
  { id: "p-old", name: "Old", globalModelId: "m-old" },
];

interface RenderOptions {
  activeProfileId?: string;
  lockedProfileId?: string | null;
  isRunning?: boolean;
  profiles?: GatewayProfileSummary[];
}

function render(options: RenderOptions = {}): string {
  const props: React.ComponentProps<typeof ComposerBar> = {
    value: "",
    cursor: 0,
    images: [],
    onChange: () => {},
    onCursorChange: () => {},
    onAttachImages: () => {},
    onRemoveImage: () => {},
    onClearImages: () => {},
    onSend: () => {},
    onStop: () => {},
    canSend: false,
    isRunning: options.isRunning ?? false,
    profiles: options.profiles ?? PROFILES,
    activeProfileId: options.activeProfileId ?? "p-global",
    lockedProfileId: options.lockedProfileId ?? null,
    tokenUsagePercent: null,
    onUpdateProfile: () => {},
    onUpdateProfileEffort: () => {},
    mentionOptions: [],
    onPickMention: () => {},
  };
  return renderToStaticMarkup(
    <MobileI18nProvider>
      <ComposerBar {...props} />
    </MobileI18nProvider>,
  );
}

/** The effort select as rendered: undefined when there is none. */
function effortSelect(html: string):
  | { disabled: boolean; title: string; locked: boolean; options: Array<[string, string, boolean]> }
  | undefined {
  const box = html.match(
    /<div class="composer-effort-selector ([^"]*)" title="([^"]*)"><select ([^>]*)>(.*?)<\/select><\/div>/,
  );
  if (!box) return undefined;
  const options = [...box[4].matchAll(/<option value="([^"]*)"( selected="")?>([^<]*)<\/option>/g)].map(
    (match): [string, string, boolean] => [match[1], match[3], Boolean(match[2])],
  );
  return {
    locked: box[1].trim() === "locked",
    title: box[2],
    disabled: /\bdisabled=""/.test(box[3]),
    options,
  };
}

const count = (html: string, needle: string) => html.split(needle).length - 1;

runCase("the effort select shows the shown profile's level among its model's levels, beside the profile select", () => {
  const html = render();
  const select = effortSelect(html);
  assertDeepEqual(
    select,
    {
      locked: false,
      title: "Effort for every call",
      disabled: false,
      options: [
        ["off", "Off", false],
        ["low", "Low", false],
        ["medium", "Medium", false],
        ["high", "High", true],
      ],
    },
    "global profile",
  );
  assertEqual(count(html, "composer-effort-selector"), 1, "one effort select");
  assertEqual(
    html.indexOf("composer-profile-selector") < html.indexOf("composer-effort-selector"),
    true,
    "right of the profile select",
  );
  assertEqual(count(html, 'aria-label="Select effort"'), 1, "labelled");
  const mix = effortSelect(render({ activeProfileId: "p-mix" }));
  assertEqual(mix?.title, "Effort of the global model. Set other roles on the profile card.", "composable tooltip");
  assertDeepEqual(
    mix?.options.map(([value, , selected]) => [value, selected]),
    [
      ["off", false],
      ["low", true],
      ["high", false],
    ],
    "composable levels",
  );
});

runCase("no effort select when the shown profile has no effort (no reasoning section, a 2.0.0 backend, no profile)", () => {
  for (const activeProfileId of ["p-plain", "p-old", "p-deleted"]) {
    const html = render({ activeProfileId });
    assertEqual(count(html, "composer-effort-selector"), 0, activeProfileId);
    assertEqual(count(html, "composer-profile-selector"), 1, `${activeProfileId}: the profile select stays`);
  }
  assertEqual(count(render({ profiles: [], activeProfileId: "" }), "composer-effort-selector"), 0, "no profiles");
  // no active profile: the profile select shows the first profile, and so does the effort select
  assertEqual(effortSelect(render({ activeProfileId: "" }))?.options.find((option) => option[2])?.[0], "high", "first profile");
});

runCase("the effort select is locked exactly when the profile select is, and follows the locked profile", () => {
  const profileDisabled = (html: string) =>
    /<div class="composer-profile-selector [^"]*">(?:<svg.*?<\/svg>)?<select [^>]*disabled=""/.test(html);
  const matrix: Array<[RenderOptions, boolean]> = [
    [{ isRunning: false, lockedProfileId: null }, false],
    [{ isRunning: true, lockedProfileId: null }, false],
    [{ isRunning: false, lockedProfileId: "p-global" }, false],
    [{ isRunning: true, lockedProfileId: "p-global" }, true],
  ];
  for (const [options, locked] of matrix) {
    const html = render(options);
    const select = effortSelect(html);
    assertEqual(select?.disabled, locked, `${JSON.stringify(options)}: effort disabled`);
    assertEqual(select?.locked, locked, `${JSON.stringify(options)}: effort locked style`);
    assertEqual(profileDisabled(html), locked, `${JSON.stringify(options)}: profile disabled`);
  }
  // a run locked to another profile than the active one: both selects show the locked profile
  const html = render({ isRunning: true, activeProfileId: "p-global", lockedProfileId: "p-mix" });
  const select = effortSelect(html);
  assertEqual(select?.disabled, true, "locked");
  assertEqual(select?.options.find((option) => option[2])?.[0], "low", "the locked profile's level");
  // not running any more: the locked id still picks the shown profile (as the profile select does), now enabled
  const after = effortSelect(render({ isRunning: false, activeProfileId: "p-global", lockedProfileId: "p-mix" }));
  assertEqual(after?.disabled, false, "enabled after the run");
  assertEqual(after?.options.find((option) => option[2])?.[0], "low", "still the profile the profile select shows");
});

runCase("level names and tooltips follow the phone's language", () => {
  storedLocale = "zh-CN";
  try {
    const select = effortSelect(render());
    assertEqual(select?.title, "每一次调用的强度", "zh tooltip");
    assertDeepEqual(
      select?.options.map(([, label]) => label),
      ["关闭", "低", "中", "高"],
      "zh labels",
    );
  } finally {
    storedLocale = null;
  }
});

runCase("a model's own level names replace the standard ones; the values stay the level ids", () => {
  const named: GatewayProfileSummary = {
    ...PROFILES[0],
    effortNames: { high: "Deep", medium: "Balanced", max: "Ultra" },
  };
  const options = () => effortSelect(render({ profiles: [named, ...PROFILES.slice(1)] }))?.options;
  assertDeepEqual(
    options(),
    [
      ["off", "Off", false],
      ["low", "Low", false],
      ["medium", "Balanced", false],
      ["high", "Deep", true],
    ],
    "named levels (max is not offered)",
  );
  // the model's names are the model's: the phone's language changes only the standard names
  storedLocale = "zh-CN";
  try {
    assertDeepEqual(options()?.map(([, label]) => label), ["关闭", "低", "Balanced", "Deep"], "zh");
  } finally {
    storedLocale = null;
  }
  // an unstorable name from the gateway shows the standard name
  const junk = { ...named, effortNames: { high: " Deep", low: "x".repeat(25) } } as unknown as GatewayProfileSummary;
  assertDeepEqual(
    effortSelect(render({ profiles: [junk] }))?.options.map(([, label]) => label),
    ["Off", "Low", "Medium", "High"],
    "invalid names dropped",
  );
  // the select cuts a long name short instead of growing (source check)
  const css = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../styles.css"), "utf8").replace(/\s+/g, " ");
  assertEqual(
    css.includes(".composer-effort-selector select { border: none; background: transparent; color: var(--ink-soft); font-size: 11px; font-weight: 500; outline: none; width: 100%; /* a model's own level name can be long */ text-overflow: ellipsis; white-space: nowrap; overflow: hidden; }"),
    true,
    "styles.css: the effort select ellipsis",
  );
  assertEqual(css.includes(".composer-effort-selector { display: inline-flex;") && css.includes("max-width: 76px; flex-shrink: 0; }"), true, "bounded width");
});

runCase("a pick goes through the no-op rule to models:setProfileEffort for the main role (source check)", () => {
  // events need a DOM, which these specs do not have: the wiring from the select to the gateway is read from the source
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const flat = (file: string) => readFileSync(path.resolve(dir, file), "utf8").replace(/\s+/g, " ");
  const pins: Array<[string, string]> = [
    [
      "ComposerBar.tsx",
      "onChange={(event) => { const effort = profileEffortToStore( effortSelect, event.target.value, ); if (effort) onUpdateProfileEffort(shownProfile.id, effort); }}",
    ],
    [
      "../../App.tsx",
      "onUpdateProfileEffort={(profileId, effort) => void actions.updateProfileEffort(profileId, effort) }",
    ],
    [
      "../../hooks/useMobileController.ts",
      '}>("models:setProfileEffort", { profileId, role: "main", effort });',
    ],
  ];
  for (const [file, expected] of pins) {
    const source = flat(file);
    assertEqual(source.split(expected).length - 1, 1, `${file}: ${expected}`);
  }
});

console.log("All ComposerBar extreme tests passed.");
