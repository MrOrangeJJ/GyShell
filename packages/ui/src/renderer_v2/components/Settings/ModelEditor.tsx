import React, { useState } from "react";
import {
  X,
  Key,
  Globe,
  Box,
  Tag,
  Loader2,
  Plug,
  Image as ImageIcon,
  ArrowUpToLine,
  Ruler,
  History,
  Languages,
  MessageSquareText,
} from "lucide-react";
import { observer } from "mobx-react-lite";
import type { AppStore } from "../../stores/AppStore";
import type { ModelDefinition } from "../../lib/ipcTypes";
import { NumericInput } from "../Common/NumericInput";
import { Select } from "../../platform/Select";
import { ModelRequestParametersEditor } from "./ModelRequestParametersEditor";
import { EditorSwitchRow, ModelReasoningEditor } from "./ModelReasoningEditor";
import {
  DIALECT_CHOICES,
  EDITOR_API_TYPES,
  apiKeyCanBeSaved,
  capabilitySwitchContext,
  cardName,
  capabilitySwitchOn,
  defaultBaseUrl,
  editorApiType,
  editorCapabilityOverrides,
  editorDialectChoice,
  editorReasoningKeys,
  editorShowsCapability,
  editorShowsDialect,
  formatMaxOutputTokens,
  inferredDialect,
  newModelCapabilities,
  parseMaxOutputTokens,
  reasoningFromTable,
  reasoningTableFrom,
  withCapabilitySwitch,
  withDialectChoice,
  type DialectChoice,
} from "./modelEditorModel";
import {
  DEFAULT_MODEL_MAX_TOKENS,
  resolveModelEndpoint,
  type ModelCapabilityName,
} from "@gyshell/shared";

const CAPABILITY_ICONS: Record<ModelCapabilityName, React.ReactNode> = {
  imageInput: <ImageIcon size={15} strokeWidth={2} />,
  nativeReasoningReplay: <History size={15} strokeWidth={2} />,
  midHistorySystem: <MessageSquareText size={15} strokeWidth={2} />,
};

/**
 * One labelled field of the model editor: icon, short label, then the control.
 * An input's row is a <label>, so a click anywhere in it focuses the input. A
 * Select's row (`select`) is a <div>: a <label> would hand the click that
 * closed the list to the trigger, which opens it again; the Select is named
 * with its own `ariaLabel`. `span` is the width in the 12 columns of the field
 * grid (default: half); a narrow editor stacks every field. `error` marks the
 * row and shows its text on a line of its own under it; the control points at
 * that line with aria-describedby (`error.id`).
 */
function EditorField(props: {
  icon: React.ReactNode;
  label: string;
  span?: number;
  select?: boolean;
  title?: string;
  error?: { id: string; text: string };
  children: React.ReactNode;
}): React.ReactElement {
  const Row = props.select ? "div" : "label";
  const className = props.error
    ? "editor-row editor-field is-invalid"
    : "editor-row editor-field";
  const style = props.span
    ? ({ "--editor-field-span": props.span } as React.CSSProperties)
    : undefined;
  return (
    <>
      <Row className={className} title={props.title} style={style}>
        <span className="editor-icon">{props.icon}</span>
        <span className="editor-field-label">{props.label}</span>
        {props.children}
      </Row>
      {props.error ? (
        <div id={props.error.id} className="editor-field-error">
          {props.error.text}
        </div>
      ) : null}
    </>
  );
}

/**
 * Adds or edits one model. Fields in two columns: name and model ID; API and
 * API key; base URL and (Chat) dialect; context window and max output tokens.
 * Then the Accepts images and (Anthropic) Mid-chat system messages switches;
 * Reasoning (switch, level table beside the replay switch);
 * request parameters. The switches and the reasoning
 * section read and write through modelEditorModel, so an untouched switch or
 * section is saved as it was. With `duplicateOf` it adds a new model that
 * starts as a copy of that one (a new id, its name marked as a copy); nothing
 * is stored until Save.
 */
export const ModelEditor = observer(
  ({
    store,
    modelId,
    duplicateOf,
    onClose,
  }: {
    store: AppStore;
    modelId?: string;
    duplicateOf?: string;
    onClose: () => void;
  }) => {
    const t = store.i18n.t;
    // the model as the editor opened it (a new model: its initial switches; a copy: the model it copies); every
    // "as it was" rule compares to this
    const [opened] = useState(() => {
      const existing = store.settings?.models.items.find(
        (m) => m.id === (modelId ?? duplicateOf),
      );
      const endpoint = existing ? resolveModelEndpoint(existing) : undefined;
      return {
        existing,
        capabilities: existing ? existing.capabilities : newModelCapabilities(),
        reasoning: existing?.reasoning,
        // an untouched section is kept only on this API and dialect (reasoningFromTable)
        openedReasoning: endpoint
          ? {
              reasoning: existing?.reasoning,
              apiType: endpoint.apiType,
              dialect: endpoint.dialect,
            }
          : undefined,
        hadReasoning: reasoningTableFrom(existing?.reasoning, existing?.apiType)
          .enabled,
      };
    });

    const [draft, setDraft] = useState<ModelDefinition>(() => {
      const existing = opened.existing;
      if (existing) {
        return {
          ...existing,
          ...(duplicateOf
            ? {
                id: `model-${Date.now()}`,
                name: t.common.copyName(cardName(existing.name)),
              }
            : {}),
          maxTokens:
            typeof existing.maxTokens === "number"
              ? existing.maxTokens
              : DEFAULT_MODEL_MAX_TOKENS,
        };
      }
      return {
        id: `model-${Date.now()}`,
        name: "",
        model: "",
        baseUrl: "",
        apiKey: "",
        maxTokens: DEFAULT_MODEL_MAX_TOKENS,
        apiType: "openai-chat",
        capabilities: newModelCapabilities(),
      };
    });
    const [reasoningTable, setReasoningTable] = useState(() =>
      reasoningTableFrom(opened.reasoning, opened.existing?.apiType),
    );
    const [isSaving, setIsSaving] = useState(false);
    const [requestParametersValid, setRequestParametersValid] = useState(true);
    const [maxOutputTokensText, setMaxOutputTokensText] = useState(() =>
      formatMaxOutputTokens(opened.existing?.maxOutputTokens),
    );

    const endpoint = resolveModelEndpoint(draft);
    const switchContext = capabilitySwitchContext(
      draft,
      reasoningTable.enabled,
      opened.hadReasoning,
    );
    const capabilities = editorCapabilityOverrides(
      draft.capabilities,
      switchContext,
    );
    const reasoningResult = reasoningFromTable(
      reasoningTable,
      endpoint.apiType,
      endpoint.dialect,
      opened.openedReasoning,
    );
    const reasoningKeys = editorReasoningKeys(draft, reasoningTable.enabled);
    const maxOutputTokensValid = parseMaxOutputTokens(maxOutputTokensText).valid;
    const apiKeyValid = apiKeyCanBeSaved(draft.apiKey);
    const canSave =
      requestParametersValid &&
      maxOutputTokensValid &&
      apiKeyValid &&
      reasoningResult.issues.length === 0;
    const errorIdPrefix = React.useId();
    const apiKeyError = apiKeyValid
      ? undefined
      : { id: `${errorIdPrefix}api-key`, text: t.settings.apiKeyInvalid };
    const maxOutputTokensError = maxOutputTokensValid
      ? undefined
      : {
          id: `${errorIdPrefix}max-output`,
          text: t.settings.maxOutputTokensInvalid,
        };
    const apiTypeOptions = EDITOR_API_TYPES.map((value) => ({
      value,
      label: t.settings.modelApiTypes[value],
    }));
    const showsDialect = editorShowsDialect(draft.apiType);
    const dialectOptions = DIALECT_CHOICES.map((value: DialectChoice) => ({
      value,
      label:
        value === "auto"
          ? t.settings.modelDialectAuto(
              t.settings.modelDialects[inferredDialect(draft.baseUrl)],
            )
          : t.settings.modelDialects[value],
    }));
    const capabilityLabels: Record<ModelCapabilityName, string> = {
      imageInput: t.settings.modelCapabilityImageInput,
      nativeReasoningReplay: t.settings.modelCapabilityNativeReasoningReplay,
      midHistorySystem: t.settings.modelCapabilityMidHistorySystem,
    };
    const capabilityTooltips: Record<ModelCapabilityName, string> = {
      imageInput: t.settings.tooltips.modelCapabilityImageInput,
      nativeReasoningReplay:
        t.settings.tooltips.modelCapabilityNativeReasoningReplay,
      midHistorySystem: t.settings.tooltips.modelCapabilityMidHistorySystem,
    };
    const capabilitySwitch = (name: ModelCapabilityName) =>
      editorShowsCapability(name, switchContext) ? (
        <EditorSwitchRow
          key={name}
          icon={CAPABILITY_ICONS[name]}
          label={capabilityLabels[name]}
          tooltip={capabilityTooltips[name]}
          checked={capabilitySwitchOn(capabilities, name, switchContext)}
          disabled={isSaving}
          onChange={(on) =>
            setDraft((current) => ({
              ...current,
              capabilities: withCapabilitySwitch(
                current.capabilities,
                opened.capabilities,
                name,
                on,
                switchContext,
              ),
            }))
          }
        />
      ) : null;

    const updateRequestParameters = React.useCallback(
      (requestParameters: ModelDefinition["requestParameters"]) => {
        setDraft((current) => ({ ...current, requestParameters }));
      },
      [],
    );
    const updateRequestParametersValidity = React.useCallback(
      (valid: boolean) => {
        setRequestParametersValid(valid);
      },
      [],
    );

    React.useEffect(() => {
      const handleKeyDown = (event: KeyboardEvent) => {
        if (event.key === "Escape" && !isSaving) onClose();
      };
      window.addEventListener("keydown", handleKeyDown);
      return () => window.removeEventListener("keydown", handleKeyDown);
    }, [isSaving, onClose]);

    const save = async () => {
      if (!canSave) return;
      setIsSaving(true);
      try {
        await store.saveModel({
          ...draft,
          capabilities,
          reasoning: reasoningResult.reasoning,
        });
        onClose();
      } finally {
        setIsSaving(false);
      }
    };

    return (
      <div
        className="model-editor-overlay"
        role="presentation"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget && !isSaving) onClose();
        }}
      >
        <div
          className="model-editor-card"
          role="dialog"
          aria-modal="true"
          aria-labelledby="model-editor-title"
        >
          <div className="editor-header">
            <h3 id="model-editor-title">
              {duplicateOf
                ? t.settings.duplicateModel
                : modelId
                  ? t.settings.editModel
                  : t.settings.addModel}
            </h3>
            <button
              className="icon-btn-sm"
              onClick={onClose}
              disabled={isSaving}
              title={t.common.close}
              aria-label={t.common.close}
            >
              <X size={16} />
            </button>
          </div>
          <div className="editor-body">
            <div className="editor-fields">
              <EditorField
                icon={<Tag size={15} strokeWidth={2} />}
                label={t.settings.modelFields.name}
              >
                <input
                  className="editor-input"
                  autoFocus
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  disabled={isSaving}
                />
              </EditorField>
              <EditorField
                icon={<Box size={15} strokeWidth={2} />}
                label={t.settings.modelFields.model}
              >
                <input
                  className="editor-input"
                  spellCheck={false}
                  value={draft.model}
                  onChange={(e) => setDraft({ ...draft, model: e.target.value })}
                  disabled={isSaving}
                />
              </EditorField>
              <EditorField
                icon={<Plug size={15} strokeWidth={2} />}
                label={t.settings.modelFields.apiType}
                title={t.settings.tooltips.modelApiType}
                select
              >
                <Select
                  className="editor-select"
                  ariaLabel={t.settings.modelFields.apiType}
                  value={editorApiType(draft.apiType)}
                  options={apiTypeOptions}
                  onChange={(next) =>
                    setDraft((current) => ({
                      ...current,
                      apiType: next as ModelDefinition["apiType"],
                    }))
                  }
                  disabled={isSaving}
                />
              </EditorField>
              <EditorField
                icon={<Key size={15} strokeWidth={2} />}
                label={t.settings.modelFields.apiKey}
                error={apiKeyError}
              >
                <input
                  type="password"
                  className="editor-input"
                  aria-invalid={!apiKeyValid}
                  aria-describedby={apiKeyError?.id}
                  value={draft.apiKey || ""}
                  onChange={(e) => setDraft({ ...draft, apiKey: e.target.value })}
                  disabled={isSaving}
                />
              </EditorField>
              <EditorField
                icon={<Globe size={15} strokeWidth={2} />}
                label={t.settings.modelFields.baseUrl}
                span={showsDialect ? 7 : 12}
              >
                <input
                  className="editor-input"
                  spellCheck={false}
                  placeholder={t.settings.baseUrlPlaceholder(
                    defaultBaseUrl(editorApiType(draft.apiType)),
                  )}
                  value={draft.baseUrl || ""}
                  onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })}
                  disabled={isSaving}
                />
              </EditorField>
              {showsDialect ? (
                <EditorField
                  icon={<Languages size={15} strokeWidth={2} />}
                  label={t.settings.modelFields.dialect}
                  title={t.settings.tooltips.modelDialect}
                  span={5}
                  select
                >
                  <Select
                    className="editor-select"
                    ariaLabel={t.settings.modelFields.dialect}
                    value={editorDialectChoice(draft.dialect)}
                    options={dialectOptions}
                    onChange={(next) =>
                      setDraft((current) =>
                        withDialectChoice(current, next as DialectChoice),
                      )
                    }
                    disabled={isSaving}
                  />
                </EditorField>
              ) : null}
              <EditorField
                icon={<Ruler size={15} strokeWidth={2} />}
                label={t.settings.modelFields.contextWindow}
              >
                <NumericInput
                  className="editor-input"
                  placeholder={t.settings.maxTokensPlaceholder}
                  value={draft.maxTokens}
                  onChange={(val) => setDraft({ ...draft, maxTokens: val })}
                  disabled={isSaving}
                  min={0}
                />
              </EditorField>
              <EditorField
                icon={<ArrowUpToLine size={15} strokeWidth={2} />}
                label={t.settings.modelFields.maxOutputTokens}
                title={t.settings.tooltips.modelMaxOutputTokens}
                error={maxOutputTokensError}
              >
                <input
                  className="editor-input"
                  inputMode="numeric"
                  placeholder={t.settings.maxOutputTokensPlaceholder}
                  aria-invalid={!maxOutputTokensValid}
                  aria-describedby={maxOutputTokensError?.id}
                  value={maxOutputTokensText}
                  onChange={(event) => {
                    const text = event.target.value;
                    setMaxOutputTokensText(text);
                    const parsed = parseMaxOutputTokens(text);
                    if (parsed.valid) {
                      setDraft((current) => ({
                        ...current,
                        maxOutputTokens: parsed.value,
                      }));
                    }
                  }}
                  disabled={isSaving}
                />
              </EditorField>
            </div>
            <div className="editor-switches">
              {capabilitySwitch("imageInput")}
              {capabilitySwitch("midHistorySystem")}
            </div>
            <ModelReasoningEditor
              t={t}
              table={reasoningTable}
              apiType={endpoint.apiType}
              dialect={endpoint.dialect}
              issues={reasoningResult.issues}
              disabled={isSaving}
              onChange={setReasoningTable}
            >
              {capabilitySwitch("nativeReasoningReplay")}
            </ModelReasoningEditor>
            <ModelRequestParametersEditor
              t={t}
              apiType={editorApiType(draft.apiType)}
              reasoningKeys={reasoningKeys}
              value={draft.requestParameters}
              disabled={isSaving}
              onChange={updateRequestParameters}
              onValidationChange={updateRequestParametersValidity}
            />
          </div>
          <div className="editor-footer">
            <span className="editor-footer-note">
              {t.settings.modelSaveNoTest}
            </span>
            <button
              className="btn-secondary"
              onClick={onClose}
              disabled={isSaving}
            >
              {t.common.cancel}
            </button>
            <button
              className="btn-primary"
              onClick={save}
              disabled={!draft.name || !draft.model || !canSave || isSaving}
            >
              {isSaving ? <Loader2 size={16} className="spin" /> : t.common.save}
            </button>
          </div>
        </div>
      </div>
    );
  },
);
