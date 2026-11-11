import React, { useEffect, useId, useRef } from "react";
import { Brain, Plus, Trash2 } from "lucide-react";
import {
  REASONING_EFFORTS,
  REASONING_LEVEL_NAME_MAX_LENGTH,
  type ModelApiType,
  type ModelDialectId,
  type ReasoningEffort,
} from "@gyshell/shared";
import {
  reasoningHint,
  reasoningLevelsToAdd,
  reasoningOffSendsValue,
  reasoningTableDefault,
  withReasoningLevel,
  withReasoningRow,
  type ReasoningTable,
  type ReasoningTableIssue,
} from "./modelEditorModel";

function issueKey(issue: ReasoningTableIssue): string {
  switch (issue.code) {
    case "no_levels":
      return issue.code;
    case "duplicate_name":
      return `${issue.code}:${issue.levels.join(",")}`;
    default:
      return `${issue.code}:${issue.level}`;
  }
}

function issueText(t: any, issue: ReasoningTableIssue): string {
  switch (issue.code) {
    case "no_levels":
      return t.settings.reasoningNoLevels;
    case "invalid_budget":
      return t.settings.reasoningInvalidBudget(
        t.settings.reasoningLevels[issue.level],
      );
    case "invalid_name":
      return t.settings.reasoningInvalidName(
        t.settings.reasoningLevels[issue.level],
        REASONING_LEVEL_NAME_MAX_LENGTH,
      );
    case "duplicate_name":
      return t.settings.reasoningDuplicateName(issue.name);
  }
}

/**
 * Where the focus goes when `level` is removed from the `added` levels: the
 * remove button of the row that takes its place (the next row, else the one
 * before), else the button that adds it back.
 */
export function focusAfterRemove(
  added: readonly ReasoningEffort[],
  level: ReasoningEffort,
): string {
  const index = added.indexOf(level);
  const next = added[index + 1] ?? added[index - 1];
  return next
    ? `.reasoning-remove[data-level="${next}"]`
    : `.reasoning-add-level[data-level="${level}"]`;
}

/** One on/off row of the model editor: icon, label and a switch (the tooltip is the row's title). */
export function EditorSwitchRow(props: {
  icon: React.ReactNode;
  label: string;
  tooltip: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}): React.ReactElement {
  return (
    <div className="editor-row editor-row-toggle" title={props.tooltip}>
      <span className="editor-icon">{props.icon}</span>
      <span className="editor-toggle-label">{props.label}</span>
      <label className="switch">
        <input
          type="checkbox"
          aria-label={props.label}
          checked={props.checked}
          disabled={props.disabled}
          onChange={(event) => props.onChange(event.target.checked)}
        />
        <span className="switch-slider" />
      </label>
    </div>
  );
}

/**
 * The Reasoning section of the model editor: the "Reasoning model" switch,
 * then the list of the levels the model has, one row each (its place on the
 * scale, the name GyShell shows, what is sent, Default, Remove), the buttons
 * that add the other levels, and the issues that block Save; under it the
 * replay switch (`children`) and the hint of the API.
 */
export function ModelReasoningEditor(props: {
  t: any;
  table: ReasoningTable;
  apiType: ModelApiType;
  dialect: ModelDialectId;
  issues: readonly ReasoningTableIssue[];
  disabled?: boolean;
  onChange: (table: ReasoningTable) => void;
  children?: React.ReactNode;
}): React.ReactElement {
  const { t, table } = props;
  const radioName = useId();
  const errorIdPrefix = useId();
  const shownDefault = reasoningTableDefault(table);
  const offSendsValue = reasoningOffSendsValue(props.apiType, props.dialect);
  const hint = reasoningHint(props.apiType, props.dialect);
  const added = REASONING_EFFORTS.filter((level) => table.rows[level].offered);
  const toAdd = reasoningLevelsToAdd(table);
  // each issue's line has an id; the inputs it is about point at it (aria-describedby)
  const errorId = (index: number) => `${errorIdPrefix}reasoning-issue-${index}`;
  const valueErrors = new Map<ReasoningEffort, string[]>();
  const nameErrors = new Map<ReasoningEffort, string[]>();
  const point = (
    errors: Map<ReasoningEffort, string[]>,
    level: ReasoningEffort,
    id: string,
  ) => errors.set(level, [...(errors.get(level) ?? []), id]);
  props.issues.forEach((issue, index) => {
    if (issue.code === "invalid_budget")
      point(valueErrors, issue.level, errorId(index));
    if (issue.code === "invalid_name")
      point(nameErrors, issue.level, errorId(index));
    if (issue.code === "duplicate_name") {
      for (const level of issue.levels)
        point(nameErrors, level, errorId(index));
    }
  });
  const columns = t.settings.reasoningColumnTooltips;
  // Adding or removing a level unmounts the control just pressed; the focus
  // moves to the control the next step most likely needs: the new row's name,
  // or focusAfterRemove.
  const rootRef = useRef<HTMLElement>(null);
  const pendingFocus = useRef<string | null>(null);
  useEffect(() => {
    const selector = pendingFocus.current;
    if (!selector) return;
    pendingFocus.current = null;
    rootRef.current?.querySelector<HTMLElement>(selector)?.focus();
  });
  const change = (next: ReasoningTable, focus: string) => {
    pendingFocus.current = focus;
    props.onChange(next);
  };

  return (
    <section className="reasoning-editor" ref={rootRef}>
      <EditorSwitchRow
        icon={<Brain size={15} strokeWidth={2} />}
        label={t.settings.modelReasoning}
        tooltip={t.settings.tooltips.modelReasoning}
        checked={table.enabled}
        disabled={props.disabled}
        onChange={(enabled) => props.onChange({ ...table, enabled })}
      />
      {table.enabled ? (
        <div className="reasoning-editor-body">
          <div className="reasoning-levels">
            {added.length > 0 ? (
              <table className="reasoning-table">
                <thead>
                  <tr>
                    <th title={columns.level}>
                      {t.settings.reasoningColumnLevel}
                    </th>
                    <th title={columns.name}>
                      {t.settings.reasoningColumnName}
                    </th>
                    <th title={columns.sentAs}>
                      {t.settings.reasoningColumnSentAs}
                    </th>
                    <th title={columns.default}>
                      {t.settings.reasoningColumnDefault}
                    </th>
                    <th aria-label={t.settings.reasoningRemoveLevel} />
                  </tr>
                </thead>
                <tbody>
                  {added.map((level) => {
                    const row = table.rows[level];
                    const levelName: string = t.settings.reasoningLevels[level];
                    return (
                      <tr key={level}>
                        <td className="reasoning-level">{levelName}</td>
                        <td className="reasoning-name">
                          <input
                            className="reasoning-value-input reasoning-name-input"
                            aria-label={`${levelName}: ${t.settings.reasoningColumnName}`}
                            aria-invalid={nameErrors.has(level)}
                            aria-describedby={nameErrors.get(level)?.join(" ")}
                            data-level={level}
                            spellCheck={false}
                            maxLength={REASONING_LEVEL_NAME_MAX_LENGTH}
                            value={row.name}
                            placeholder={t.chat.effortLevels[level]}
                            disabled={props.disabled}
                            onChange={(event) =>
                              props.onChange(
                                withReasoningRow(table, level, {
                                  name: event.target.value,
                                }),
                              )
                            }
                          />
                        </td>
                        <td className="reasoning-value">
                          {level === "off" && !offSendsValue ? (
                            <span className="reasoning-off-fixed">
                              {t.settings.reasoningOffFixed}
                            </span>
                          ) : (
                            <input
                              className="reasoning-value-input"
                              aria-label={`${levelName}: ${t.settings.reasoningColumnSentAs}`}
                              aria-invalid={valueErrors.has(level)}
                              aria-describedby={valueErrors
                                .get(level)
                                ?.join(" ")}
                              spellCheck={false}
                              value={row.text}
                              placeholder={
                                level === "off"
                                  ? t.settings.reasoningOffNoValue
                                  : level
                              }
                              disabled={props.disabled}
                              onChange={(event) =>
                                props.onChange(
                                  withReasoningRow(table, level, {
                                    text: event.target.value,
                                  }),
                                )
                              }
                            />
                          )}
                        </td>
                        <td className="reasoning-default">
                          <input
                            type="radio"
                            name={radioName}
                            aria-label={`${levelName}: ${t.settings.reasoningColumnDefault}`}
                            checked={shownDefault === level}
                            disabled={props.disabled}
                            onChange={() =>
                              props.onChange({ ...table, defaultEffort: level })
                            }
                          />
                        </td>
                        <td className="reasoning-remove-cell">
                          <button
                            type="button"
                            className="reasoning-remove"
                            title={t.settings.reasoningRemoveLevel}
                            aria-label={`${levelName}: ${t.settings.reasoningRemoveLevel}`}
                            data-level={level}
                            disabled={props.disabled}
                            onClick={() =>
                              change(
                                withReasoningLevel(table, level, false),
                                focusAfterRemove(added, level),
                              )
                            }
                          >
                            <Trash2 size={13} />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            ) : null}
            {toAdd.length > 0 ? (
              <div
                className="reasoning-add"
                role="group"
                aria-label={t.settings.reasoningAddLevel}
              >
                <span className="reasoning-add-label">
                  {t.settings.reasoningAddLevel}
                </span>
                {toAdd.map((level) => {
                  const levelName: string = t.settings.reasoningLevels[level];
                  return (
                    <button
                      key={level}
                      type="button"
                      className="reasoning-add-level"
                      aria-label={`${t.settings.reasoningAddLevel}: ${levelName}`}
                      data-level={level}
                      disabled={props.disabled}
                      onClick={() =>
                        change(
                          withReasoningLevel(table, level, true),
                          `.reasoning-name-input[data-level="${level}"]`,
                        )
                      }
                    >
                      <Plus size={12} />
                      {levelName}
                    </button>
                  );
                })}
              </div>
            ) : null}
            {props.issues.map((issue, index) => (
              <div
                className="reasoning-error"
                key={issueKey(issue)}
                id={errorId(index)}
              >
                {issueText(t, issue)}
              </div>
            ))}
          </div>
          <div className="reasoning-options">
            {props.children}
            {hint ? (
              <p className="reasoning-hint">
                {t.settings.reasoningHints[hint]}
              </p>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}
