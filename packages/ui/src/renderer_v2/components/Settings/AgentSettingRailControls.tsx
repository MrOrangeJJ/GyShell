import React from "react";
import clsx from "clsx";
import { observer } from "mobx-react-lite";
import { AlertTriangle, Plus, Trash2, X } from "lucide-react";
import type { AppStore } from "../../stores/AppStore";
import { ConfirmDialog } from "../Common/ConfirmDialog";
import { FloatingContextMenu } from "../Common/FloatingContextMenu";

interface AgentSettingRailControlsProps {
  store: AppStore;
}

const MAX_AGENT_SETTING_PROFILES = 5;

interface ProfileMenuState {
  profileId: string;
  slotNumber: number;
  x: number;
  y: number;
}

type PendingAgentSettingAction =
  | { type: "save" }
  | { type: "apply"; profileId: string; experimentalToolNames: string[] }
  | { type: "delete"; profileId: string };

export const AgentSettingRailControls: React.FC<AgentSettingRailControlsProps> =
  observer(({ store }) => {
    const t = store.i18n.t;
    const [profileMenu, setProfileMenu] =
      React.useState<ProfileMenuState | null>(null);
    const [pendingAction, setPendingAction] =
      React.useState<PendingAgentSettingAction | null>(null);
    const [busy, setBusy] = React.useState(false);
    const profiles = store.agentSettingState.profiles;
    const canSave = profiles.length < MAX_AGENT_SETTING_PROFILES;
    const warnings = store.agentSettingWarnings;

    const closeProfileMenu = React.useCallback(() => setProfileMenu(null), []);

    const runBusyAction = React.useCallback(
      async (action: () => Promise<unknown>) => {
        if (busy) return;
        setBusy(true);
        try {
          await action();
        } finally {
          setBusy(false);
        }
      },
      [busy],
    );

    const pendingActionProfile =
      pendingAction && pendingAction.type !== "save"
        ? profiles.find((profile) => profile.id === pendingAction.profileId) ||
          null
        : null;

    React.useEffect(() => {
      if (
        pendingAction &&
        pendingAction.type !== "save" &&
        !pendingActionProfile
      ) {
        setPendingAction(null);
      }
    }, [pendingAction, pendingActionProfile]);

    const pendingDialog = (() => {
      if (!pendingAction) return null;
      if (pendingAction.type === "save") {
        return {
          title: t.settings.saveCurrentAgentSettingTitle,
          message: t.settings.saveCurrentAgentSettingMessage,
          confirmText: t.common.save,
          danger: false,
          onConfirm: () => {
            void runBusyAction(async () => {
              await store.saveCurrentAgentSetting();
              setPendingAction(null);
            });
          },
        };
      }
      if (!pendingActionProfile) return null;
      if (pendingAction.type === "apply") {
        return {
          title: t.settings.experimentalToolEnableTitle,
          message: t.settings.experimentalToolEnableMessage(
            pendingAction.experimentalToolNames.join(", "),
          ),
          confirmText: t.settings.experimentalToolEnableConfirm,
          danger: true,
          onConfirm: () => {
            void runBusyAction(async () => {
              const result = await store.applyAgentSetting(
                pendingActionProfile.id,
                pendingAction.experimentalToolNames,
              );
              if (
                "kind" in result &&
                result.kind === "experimental_tool_confirmation_required"
              ) {
                setPendingAction({
                  type: "apply",
                  profileId: pendingActionProfile.id,
                  experimentalToolNames: result.experimentalToolNames,
                });
                return;
              }
              setPendingAction(null);
            });
          },
        };
      }
      return {
        title: t.settings.deleteAgentSettingTitle,
        message: t.settings.deleteAgentSettingMessage(
          pendingActionProfile.slotNumber,
        ),
        confirmText: t.common.delete,
        danger: true,
        onConfirm: () => {
          void runBusyAction(async () => {
            await store.deleteAgentSetting(pendingActionProfile.id);
            setPendingAction(null);
          });
        },
      };
    })();

    return (
      <div className="settings-agent-slot-rail">
        <div className="settings-agent-slot-row">
          {profiles.map((profile) => (
            <button
              key={profile.id}
              className={clsx("settings-agent-slot-btn", {
                "is-active":
                  store.agentSettingState.activeProfileId === profile.id,
              })}
              type="button"
              title={t.settings.agentSettingSlot(profile.slotNumber)}
              aria-label={t.settings.agentSettingSlot(profile.slotNumber)}
              disabled={busy}
              onClick={() => {
                void runBusyAction(async () => {
                  const result = await store.applyAgentSetting(profile.id);
                  if (
                    "kind" in result &&
                    result.kind === "experimental_tool_confirmation_required"
                  ) {
                    setPendingAction({
                      type: "apply",
                      profileId: profile.id,
                      experimentalToolNames: result.experimentalToolNames,
                    });
                  }
                });
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                if (busy) return;
                setProfileMenu({
                  profileId: profile.id,
                  slotNumber: profile.slotNumber,
                  x: event.clientX,
                  y: event.clientY,
                });
              }}
            >
              <span className="settings-agent-slot-number">
                {profile.slotNumber}
              </span>
            </button>
          ))}

          {canSave ? (
            <button
              className="settings-agent-slot-btn is-save"
              type="button"
              title={t.settings.saveCurrentAgentSettingDescription}
              aria-label={t.settings.saveCurrentAgentSettingDescription}
              disabled={busy}
              onClick={() => setPendingAction({ type: "save" })}
            >
              <Plus size={15} strokeWidth={2.4} />
            </button>
          ) : null}
        </div>

        {warnings.length > 0 ? (
          <div className="settings-agent-warning" role="status">
            <AlertTriangle size={14} strokeWidth={2.2} />
            <div className="settings-agent-warning-content">
              <strong>{t.settings.agentSettingPartialApplyWarning}</strong>
              {warnings.map((warning, index) => (
                <span key={`${warning}-${index}`}>{warning}</span>
              ))}
            </div>
            <button
              className="settings-agent-warning-close"
              type="button"
              title={t.common.close}
              aria-label={t.common.close}
              onClick={() => store.clearAgentSettingWarnings()}
            >
              <X size={13} strokeWidth={2.2} />
            </button>
          </div>
        ) : null}

        {profileMenu ? (
          <FloatingContextMenu
            anchor={{ x: profileMenu.x, y: profileMenu.y }}
            ariaLabel={t.settings.agentSettingSlot(profileMenu.slotNumber)}
            items={[
              {
                kind: "action",
                id: "delete",
                label: t.common.delete,
                icon: Trash2,
                danger: true,
                onSelect: () =>
                  setPendingAction({
                    type: "delete",
                    profileId: profileMenu.profileId,
                  }),
              },
            ]}
            onClose={closeProfileMenu}
          />
        ) : null}

        {pendingDialog ? (
          <ConfirmDialog
            open
            title={pendingDialog.title}
            message={pendingDialog.message}
            confirmText={pendingDialog.confirmText}
            cancelText={t.common.cancel}
            danger={pendingDialog.danger}
            loading={busy}
            onCancel={() => setPendingAction(null)}
            onConfirm={pendingDialog.onConfirm}
          />
        ) : null}
      </div>
    );
  });
