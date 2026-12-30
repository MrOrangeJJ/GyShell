import React from "react";
import { observer } from "mobx-react-lite";
import type { AppStore } from "../../stores/AppStore";
import { ConfirmDialog } from "./ConfirmDialog";

/** Asks whether the agents on this computer should learn to use gyll, or get the newer skill for it. */
export const GyllSkillOffer: React.FC<{
  store: AppStore;
  isHeldBack: boolean;
}> = observer(({ store, isHeldBack }) => {
  const { gyllSkill } = store;
  const { state, error } = gyllSkill;
  const t = store.i18n.t.settings;
  const isDue = gyllSkill.isOffered && !isHeldBack;
  const [isAlone, setIsAlone] = React.useState(false);
  React.useEffect(() => {
    if (!isDue) return;
    // it comes by itself: the next key of a user who is in another dialog is meant for that one
    const look = (): void => {
      if (document.querySelector('[aria-modal="true"]')) return;
      observer.disconnect();
      setIsAlone(true);
    };
    const observer = new MutationObserver(look);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributeFilter: ["aria-modal"],
    });
    look();
    return () => {
      observer.disconnect();
      setIsAlone(false);
    };
  }, [isDue]);

  if (!state || state.status === "current") return null;
  const { title, question } = t.gyllSkillOffers[state.status];
  const message = error
    ? [t.gyllSkillFailed(error)]
    : [
        question,
        t.gyllSkillPath(state.path),
        ...(state.isCommandMissing
          ? [t.gyllCommandMissing + t.gyllCommandWhere]
          : []),
      ];
  return (
    <ConfirmDialog
      open={isDue && isAlone}
      title={title}
      message={message.join("\n\n")}
      confirmText={t.gyllSkillActions[state.status]}
      // the keyboard stays where the user is typing
      initialFocus="none"
      cancelText={t.gyllSkillLater}
      loading={gyllSkill.isInstalling}
      onCancel={() => void gyllSkill.decline()}
      onEscape={() => gyllSkill.close()}
      onConfirm={() => void gyllSkill.install()}
    />
  );
});
