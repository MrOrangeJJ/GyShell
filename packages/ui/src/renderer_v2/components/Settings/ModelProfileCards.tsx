import React from "react";
import { createPortal } from "react-dom";
import { Trash2, X } from "lucide-react";
import { observer } from "mobx-react-lite";
import {
  MODEL_PROFILE_KINDS,
  PROFILE_BINDABLE_ROLES,
  reasoningLevelLabel,
  type ModelProfileKind,
  type ModelRole,
  type ReasoningEffort,
} from "@gyshell/shared";
import type { AppStore } from "../../stores/AppStore";
import type { ModelDefinition } from "../../lib/ipcTypes";
import { Select } from "../../platform/Select";
import { InfoTooltip } from "../Common/InfoTooltip";
import { cardName } from "./modelEditorModel";
import {
  asComposableProfile,
  profileEffortControl,
  profileRoleRow,
  selectProfileEffort,
  withRoleModel,
  type ModelProfile,
  type ProfileEffortControl,
} from "../../lib/modelProfileModel";

function logFailure(what: string) {
  return (error: unknown) => console.error(`Failed to ${what}`, error);
}

/**
 * Effort select of one role, or "—" when the role's model has no reasoning
 * section. Levels use the chat effort switch's short names, so the card and
 * the switch read the same.
 */
function ProfileEffortSelect(props: {
  t: any;
  store: AppStore;
  profileId: string;
  role: ModelRole;
  /** the line's label: names the select for screen readers ("Action Effort") */
  label: string;
  control: ProfileEffortControl | undefined;
}): React.ReactElement {
  const { t, control } = props;
  const name = `${props.label} ${t.settings.profileEffort}`;
  if (!control) {
    return (
      <span
        className="profile-effort-none"
        role="img"
        aria-label={`${name}: ${t.settings.modelCardNoReasoning}`}
      >
        {t.settings.profileNoEffort}
      </span>
    );
  }
  return (
    <Select
      className="profile-effort-select"
      ariaLabel={name}
      value={control.value}
      options={control.options.map((level) => ({
        value: level,
        label: reasoningLevelLabel(control.names, level, t.chat.effortLevels),
      }))}
      onChange={(effort) => {
        selectProfileEffort(
          props.store,
          props.profileId,
          props.role,
          control,
          effort as ReasoningEffort,
        ).catch(logFailure("set the profile effort"));
      }}
    />
  );
}

/**
 * One line of a card: role label, model select, effort select, and the note
 * under them when the role cannot use its model. The card body is a grid the
 * line joins (subgrid), so labels and selects line up across lines.
 */
function ProfileRoleRow(props: {
  label: string;
  info?: string;
  note?: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="profile-role-row">
      <div className="profile-role-label">
        {props.label}
        {props.info ? <InfoTooltip content={props.info} /> : null}
      </div>
      {props.children}
      {props.note ? (
        <div className="profile-role-note">{props.note}</div>
      ) : null}
    </div>
  );
}

/**
 * Global / Composable switch in the card header (a segmented button group,
 * like the terminal view switch); picking the other kind changes the profile.
 */
function ProfileKindSwitch(props: {
  t: any;
  kind: ModelProfileKind;
  onPick: (kind: ModelProfileKind) => void;
}): React.ReactElement {
  const { t } = props;
  return (
    <div
      className="profile-kind-switch"
      role="group"
      aria-label={t.settings.profileKind}
    >
      {MODEL_PROFILE_KINDS.map((kind) => (
        <button
          key={kind}
          type="button"
          aria-pressed={kind === props.kind}
          className={kind === props.kind ? "is-active" : undefined}
          title={t.settings.profileKindDescriptions[kind]}
          onClick={() => {
            if (kind !== props.kind) props.onPick(kind);
          }}
        >
          {t.settings.profileKinds[kind]}
        </button>
      ))}
    </div>
  );
}

/**
 * One profile card. Header: active radio, name, the kind switch,
 * delete (disabled for the last profile). A global card has one line (Model);
 * a composable card has a line per role (Global, Action, Thinking,
 * Compaction), each with a model select (roles other than Global first offer
 * the model they use without one) and an effort select. Changing to global
 * asks first (`onChangeToGlobal`). A composable card takes two rows of the
 * grid, a global card one.
 */
export const ModelProfileCard = observer(
  (props: {
    store: AppStore;
    profile: ModelProfile;
    items: readonly ModelDefinition[];
    isActive: boolean;
    canDelete: boolean;
    onDelete: () => void;
    onChangeToGlobal: () => void;
  }) => {
    const { store, profile, items } = props;
    const t = store.i18n.t;
    const save = (next: ModelProfile) => {
      store.saveProfile(next).catch(logFailure("save the profile"));
    };
    const modelOptions = items.map((m) => ({ value: m.id, label: m.name }));
    const mainEffort = profileEffortControl(profile, items, "main");
    const isGlobal = profile.kind === "global";
    const mainLabel = isGlobal
      ? t.settings.profileModel
      : t.settings.profileRoles.main;
    const className = [
      "profile-card",
      isGlobal ? "is-global" : "is-composable",
      props.isActive ? "active" : "",
    ]
      .filter(Boolean)
      .join(" ");
    // every card has these two: their names say which profile they make active or delete
    const name = cardName(profile.name);
    const activeLabel = name
      ? t.settings.profileActiveFor(name)
      : t.settings.profileActive;
    const deleteLabel = name
      ? t.settings.deleteProfileFor(name)
      : t.common.delete;

    return (
      <div className={className}>
        <div className="profile-header">
          <button
            type="button"
            className={`radio-check ${props.isActive ? "checked" : ""}`}
            aria-pressed={props.isActive}
            aria-label={activeLabel}
            title={activeLabel}
            onClick={() => {
              store
                .setActiveProfile(profile.id)
                .catch(logFailure("choose the profile"));
            }}
          />
          <input
            className="profile-name-input"
            value={profile.name}
            onChange={(e) => save({ ...profile, name: e.target.value })}
            placeholder={t.settings.profileName}
            aria-label={t.settings.profileName}
          />
          <ProfileKindSwitch
            t={t}
            kind={profile.kind}
            onPick={(kind) =>
              kind === "global"
                ? props.onChangeToGlobal()
                : save(asComposableProfile(profile))
            }
          />
          <button
            className="icon-btn-sm danger profile-delete-btn"
            onClick={props.onDelete}
            disabled={!props.canDelete}
            title={deleteLabel}
            aria-label={deleteLabel}
          >
            <Trash2 size={14} />
          </button>
        </div>

        <div className="profile-body">
          <ProfileRoleRow label={mainLabel}>
            <Select
              ariaLabel={mainLabel}
              value={profile.globalModelId}
              onChange={(id) => save({ ...profile, globalModelId: id })}
              options={modelOptions}
            />
            <ProfileEffortSelect
              t={t}
              store={store}
              profileId={profile.id}
              role="main"
              label={mainLabel}
              control={mainEffort}
            />
          </ProfileRoleRow>
          {isGlobal
            ? null
            : PROFILE_BINDABLE_ROLES.map((role) => {
                const row = profileRoleRow(profile, items, role);
                const label: string = t.settings.profileRoles[role];
                return (
                  <ProfileRoleRow
                    key={role}
                    label={label}
                    info={
                      role === "compaction"
                        ? t.settings.tooltips.compactionModel
                        : undefined
                    }
                    note={
                      row.noKey
                        ? t.settings.profileRoleNoKey[row.inheritsFrom]
                        : undefined
                    }
                  >
                    <Select
                      ariaLabel={label}
                      value={row.selected}
                      onChange={(id) => save(withRoleModel(profile, role, id))}
                      options={[
                        {
                          value: "",
                          label:
                            row.inheritsFrom === "thinking"
                              ? t.settings.profileUseThinkingModel
                              : t.settings.profileUseGlobalModel,
                        },
                        ...modelOptions,
                      ]}
                    />
                    <ProfileEffortSelect
                      t={t}
                      store={store}
                      profileId={profile.id}
                      role={role}
                      label={label}
                      control={row.effort}
                    />
                  </ProfileRoleRow>
                );
              })}
        </div>
      </div>
    );
  },
);

/**
 * The chooser `+` opens: one card per profile kind, with its name and description.
 * A modal dialog: the first kind takes the focus, Tab stays inside, Escape
 * or a press on the backdrop closes it (as in the model editor), and the
 * focus goes back to what had it (the `+` card) when it closes.
 */
export function ProfileKindChooser(props: {
  open: boolean;
  t: any;
  onPick: (kind: ModelProfileKind) => void;
  onClose: () => void;
}): React.ReactElement | null {
  const { open, onClose } = props;
  const cardRef = React.useRef<HTMLDivElement>(null);
  const firstKindRef = React.useRef<HTMLButtonElement>(null);
  React.useLayoutEffect(() => {
    if (!open) return;
    const opener =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    firstKindRef.current?.focus();
    return () => {
      if (opener?.isConnected) opener.focus();
    };
  }, [open]);
  React.useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
        return;
      }
      if (event.key !== "Tab") return;
      const card = cardRef.current;
      const controls = Array.from(
        card?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ??
          [],
      );
      if (!card || controls.length === 0) return;
      const first = controls[0];
      const last = controls[controls.length - 1];
      const focused = document.activeElement;
      const inside = card.contains(focused);
      if (event.shiftKey && (!inside || focused === first)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (!inside || focused === last)) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, onClose]);
  if (!open) return null;
  const { t } = props;
  return createPortal(
    <div
      className="gy-confirm-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t.settings.newProfile}
      onMouseDown={(event) => {
        // only a press that starts on the backdrop closes it (as in the model editor): a press that starts on
        // the card and ends on the backdrop clicks the backdrop too. preventDefault keeps the press from taking
        // the focus off the `+` card it goes back to.
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onClose();
      }}
    >
      <div ref={cardRef} className="gy-confirm-card profile-kind-chooser">
        <div className="gy-confirm-header">
          <div className="gy-confirm-title">{t.settings.newProfile}</div>
          <button
            className="icon-btn-sm"
            onClick={props.onClose}
            title={t.common.close}
            aria-label={t.common.close}
          >
            <X size={18} />
          </button>
        </div>
        <div className="gy-confirm-body profile-kind-options">
          {MODEL_PROFILE_KINDS.map((kind, index) => (
            <button
              key={kind}
              type="button"
              className="profile-kind-option"
              ref={index === 0 ? firstKindRef : undefined}
              onClick={() => props.onPick(kind)}
            >
              <span className="profile-kind-option-title">
                {t.settings.profileKinds[kind]}
              </span>
              <span className="profile-kind-option-description">
                {t.settings.profileKindDescriptions[kind]}
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  );
}
