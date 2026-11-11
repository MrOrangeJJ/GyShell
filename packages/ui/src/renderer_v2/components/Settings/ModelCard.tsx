import React from "react";
import { Box, Trash2 } from "lucide-react";
import { reasoningLevelLabel } from "@gyshell/shared";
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
  return (
    <dd className="model-card-reasoning" title={title}>
      <span className="model-card-kind">
        {t.settings.modelReasoningKinds[reasoning.kind]}
      </span>
      <span className="model-card-levels">
        {reasoning.levels.map(({ level }) => (
          <span
            key={level}
            className={
              level === reasoning.defaultEffort ? "is-default" : undefined
            }
          >
            {reasoningLevelLabel(reasoning.names, level, t.chat.effortLevels)}
          </span>
        ))}
      </span>
    </dd>
  );
}

/**
 * One base model of Settings > Model, as a card of the models grid: name and
 * model ID, the Image tag when read_file may send it images, then where
 * requests go (host; "default" when the base URL is blank), the API and
 * dialect, and how reasoning is sent (kind, offered levels with the default
 * marked; the tooltip lists what each level sends). A click anywhere opens
 * the editor; the name is a button so the keyboard reaches it too. Delete
 * shows on hover and focus.
 */
export function ModelCard(props: {
  t: any;
  item: ModelDefinition;
  onOpen: () => void;
  onDelete: () => void;
}): React.ReactElement {
  const { t, item } = props;
  const endpoint = modelCardEndpoint(item);
  const reasoning = modelCardReasoning(item);
  const image = modelListStatus(item).image;
  // every card has one: its name says which model it deletes
  const name = cardName(item.name);
  const deleteLabel = name ? t.settings.deleteModelFor(name) : t.common.delete;
  // the name button opens the editor; without a name it is named by the model ID
  const openLabel = name
    ? undefined
    : cardName(item.model) || t.settings.editModel;

  return (
    <div className="model-card" onClick={props.onOpen}>
      <div className="model-card-header">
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
        {image ? (
          <span
            className="tag image"
            title={t.settings.tooltips.modelCapabilityImageInput}
          >
            {t.settings.modelCardImage}
          </span>
        ) : null}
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
      <dl className="model-card-facts">
        <dt>{t.settings.modelCardEndpoint}</dt>
        <dd title={endpoint.url}>
          <span className="model-card-text">{endpoint.address}</span>
          {endpoint.isDefault ? (
            <span className="model-card-muted">
              {t.settings.modelCardDefaultUrl}
            </span>
          ) : null}
        </dd>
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
        <dt>{t.settings.modelCardReasoning}</dt>
        <ReasoningFact t={t} endpoint={endpoint} reasoning={reasoning} />
      </dl>
    </div>
  );
}
