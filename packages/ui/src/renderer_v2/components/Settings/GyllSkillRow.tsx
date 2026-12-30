import React from "react";
import { observer } from "mobx-react-lite";
import type { AppStore } from "../../stores/AppStore";
import { InfoTooltip } from "../Common/InfoTooltip";

/** Installs or updates the skill that teaches other agents to use gyll, and says which version they have. */
export const GyllSkillRow: React.FC<{ store: AppStore }> = observer(
  ({ store }) => {
    const { gyllSkill } = store;
    const { state } = gyllSkill;
    const t = store.i18n.t.settings;
    const isOpen = store.view === "settings";
    React.useEffect(() => {
      // `gyll skill install` changes it as well
      if (isOpen) void gyllSkill.load();
    }, [gyllSkill, isOpen]);

    const describe = (): string => {
      if (!state) return "";
      const { status, version, installedVersion } = state;
      if (status === "current") {
        return t.gyllSkillStatus.current(installedVersion ?? version);
      }
      return status === "outdated" && installedVersion
        ? t.gyllSkillStatus.outdatedFrom(installedVersion, version)
        : t.gyllSkillStatus[status];
    };
    return (
      <>
        <div className="settings-row">
          <div className="settings-row-label-with-info">
            <label>{t.gyllSkill}</label>
            <InfoTooltip content={t.tooltips.gyllSkill} />
          </div>
          <div className="settings-row-action">
            <span className="settings-row-status">{describe()}</span>
            <button
              type="button"
              className="btn-secondary"
              title={state?.path}
              disabled={!state || gyllSkill.isInstalling}
              onClick={() => void gyllSkill.install()}
            >
              {t.gyllSkillActions[state?.status ?? "missing"]}
            </button>
          </div>
        </div>
        {state?.isCommandMissing ? (
          <div className="settings-row settings-subrow">
            <span>{t.gyllCommandMissing}</span>
            <button
              type="button"
              className="btn-secondary"
              disabled={gyllSkill.isInstallingCommand}
              onClick={() => void gyllSkill.installCommand()}
            >
              {t.gyllCommandInstall}
            </button>
          </div>
        ) : null}
        {gyllSkill.error && !gyllSkill.isOffered ? (
          <div className="settings-error settings-row-error" role="alert">
            {t.gyllSkillFailed(gyllSkill.error)}
          </div>
        ) : null}
      </>
    );
  },
);
