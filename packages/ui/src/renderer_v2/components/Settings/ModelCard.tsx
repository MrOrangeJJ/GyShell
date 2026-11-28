import React from "react";
import { Box, Copy, Trash2 } from "lucide-react";
import {
  REASONING_EFFORTS,
  reasoningLevelLabel,
  type ReasoningEffort,
} from "@gyshell/shared";
import type { ModelDefinition } from "../../lib/ipcTypes";
import {
  cardName,
  modelCardEndpoint,
  modelCardLevelSend,
  modelCardReasoning,
  modelListStatus,
  type ModelCardEndpoint,
  type ModelCardLevelSend,
  type ModelCardReasoning,
} from "./modelEditorModel";

/** What a level sends, as the reasoning line's tooltip lists it. */
function sentAs(t: any, send: ModelCardLevelSend): string {
  switch (send.kind) {
    case "value":
      return String(send.value);
    case "thinkingOn":
      return t.settings.reasoningOnFixed;
    case "thinkingOff":
      return t.settings.reasoningOffFixed;
    case "noValue":
      return t.settings.reasoningOffNoValue;
  }
}

function ReasoningFact(props: {
  t: any;
  endpoint: ModelCardEndpoint;
  reasoning: ModelCardReasoning | undefined;
}): React.ReactElement {
  const { t, endpoint, reasoning } = props;
  if (!reasoning) {
    return (
      <dd className="model-card-none">{t.settings.modelCardNoReasoning}</dd>
    );
  }
  // a named level says which standard level it is, as the editor's Level column does
  const title = reasoning.levels
    .map((row) => {
      const standard: string = t.settings.reasoningLevels[row.level];
      const shown = reasoningLevelLabel(
        reasoning.names,
        row.level,
        t.settings.reasoningLevels,
      );
      const label = shown === standard ? standard : `${standard} (${shown})`;
      return `${label} → ${sentAs(t, modelCardLevelSend(endpoint, reasoning, row))}`;
    })
    .join("\n");
  const shown = (level: ReasoningEffort) =>
    reasoningLevelLabel(reasoning.names, level, t.chat.effortLevels);
  const offered = new Set(reasoning.levels.map(({ level }) => level));
  return (
    <dd className="model-card-reasoning" title={title}>
      <span className="model-card-kind">
        {t.settings.modelReasoningKinds[reasoning.kind]}
      </span>
      {/* every standard level, low to high, as a rising bar: offered ones
          filled, the default in the accent color */}
      <span
        className="model-card-ladder"
        role="img"
        aria-label={t.settings.modelCardLevels(
          reasoning.levels.map(({ level }) => shown(level)).join(", "),
        )}
      >
        {REASONING_EFFORTS.map((level, step) => (
          <i
            key={level}
            style={{ "--step": step } as React.CSSProperties}
            className={
              level === reasoning.defaultEffort
                ? "is-default"
                : offered.has(level)
                  ? "is-offered"
                  : undefined
            }
          />
        ))}
      </span>
      <span className="model-card-default">
        {shown(reasoning.defaultEffort)}
      </span>
    </dd>
  );
}

/**
 * One base model of Settings > Model, as a row of the models list: name and
 * model ID, then where requests go (host; "default" when the base URL is
 * blank), the API and dialect, and how reasoning is sent (kind, a ladder of
 * the offered levels, the default level; the tooltip lists what each level
 * sends), each under its label, then the Image tag when read_file may send it
 * images. The rows share their columns, so the facts line up down the list. A
 * click anywhere opens the editor; the name is a button so the keyboard
 * reaches it too. Duplicate and Delete show on hover and focus.
 */
export function ModelCard(props: {
  t: any;
  item: ModelDefinition;
  onOpen: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
}): React.ReactElement {
  const { t, item } = props;
  const endpoint = modelCardEndpoint(item);
  const reasoning = modelCardReasoning(item);
  const image = modelListStatus(item).image;
  // every card has them: their names say which model they act on
  const name = cardName(item.name);
  const deleteLabel = name ? t.settings.deleteModelFor(name) : t.common.delete;
  const duplicateLabel = name
    ? t.settings.duplicateModelFor(name)
    : t.common.duplicate;
  // the name button opens the editor; without a name it is named by the model ID
  const openLabel = name
    ? undefined
    : cardName(item.model) || t.settings.editModel;

  return (
    <div className="model-row" onClick={props.onOpen}>
      <div className="model-icon">
        <Box size={14} />
      </div>
      <div className="model-card-title">
        <button
          type="button"
          className="model-name"
          title={openLabel ?? item.name}
          aria-label={openLabel}
        >
          {item.name}
        </button>
        <div className="model-id" title={item.model}>
          {item.model}
        </div>
      </div>
      <dl className="model-card-facts">
        <div className="model-card-fact">
          <dt>{t.settings.modelCardEndpoint}</dt>
          <dd title={endpoint.url}>
            <span className="model-card-text">{endpoint.address}</span>
            {endpoint.isDefault ? (
              <span className="model-card-muted">
                {t.settings.modelCardDefaultUrl}
              </span>
            ) : null}
          </dd>
        </div>
        <div className="model-card-fact">
          <dt>{t.settings.modelCardApi}</dt>
          <dd>
            <span className="model-card-text">
              {t.settings.modelApiTypes[endpoint.apiType]}
            </span>
            {endpoint.dialect === "none" ? null : (
              <span
                className="model-card-muted"
                title={t.settings.modelFields.dialect}
              >
                {t.settings.modelDialects[endpoint.dialect]}
              </span>
            )}
          </dd>
        </div>
        <div className="model-card-fact">
          <dt>{t.settings.modelCardReasoning}</dt>
          <ReasoningFact t={t} endpoint={endpoint} reasoning={reasoning} />
        </div>
      </dl>
      {/* always rendered, so a row without the tag keeps its columns */}
      <div className="model-row-tags">
        {image ? (
          <span
            className="tag image"
            title={t.settings.tooltips.modelCapabilityImageInput}
          >
            {t.settings.modelCardImage}
          </span>
        ) : null}
      </div>
      <div className="model-row-actions">
        <button
          type="button"
          className="icon-btn-sm model-duplicate-btn"
          title={duplicateLabel}
          aria-label={duplicateLabel}
          onClick={(event) => {
            event.stopPropagation();
            props.onDuplicate();
          }}
        >
          <Copy size={14} />
        </button>
        <button
          type="button"
          className="icon-btn-sm danger model-delete-btn"
          title={deleteLabel}
          aria-label={deleteLabel}
          onClick={(event) => {
            event.stopPropagation();
            props.onDelete();
          }}
        >
          <Trash2 size={14} />
        </button>
      </div>
    </div>
  );
}
