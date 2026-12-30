import { makeAutoObservable, runInAction } from "mobx";

export type GyllSkillState = Awaited<
  ReturnType<Window["gyshell"]["gyllSkill"]["getState"]>
>;

/** The skill that teaches the other agents on this computer to use gyll: its state, and offering and writing it. */
export class GyllSkillStore {
  /** Null until it is known. */
  state: GyllSkillState | null = null;
  isInstalling = false;
  isInstallingCommand = false;
  /** Why it could not be written just now. */
  error = "";
  /** The user is being asked whether to install or update it. */
  isOffered = false;

  /** `onInstalled`: GyShell's own skills are read from the same folder as well, and may be others now. */
  constructor(private readonly onInstalled: () => void) {
    makeAutoObservable(this);
  }

  async load(): Promise<void> {
    try {
      const state = await window.gyshell.gyllSkill.getState();
      runInAction(() => {
        this.state = state;
        this.error = "";
      });
    } catch (error) {
      console.error("Failed to load the state of the gyll skill", error);
    }
  }

  /** Asks the user, unless there is nothing to install or the user has declined it. */
  async offer(): Promise<void> {
    await this.load();
    runInAction(() => {
      this.isOffered = this.state?.shouldOffer === true;
    });
  }

  async install(): Promise<void> {
    if (this.isInstalling) return;
    this.isInstalling = true;
    this.error = "";
    const { state, error } = await window.gyshell.gyllSkill
      .install()
      .catch((reason) => ({ state: this.state, error: String(reason) }));
    runInAction(() => {
      this.isInstalling = false;
      this.state = state;
      this.error = error ?? "";
      if (!error || state?.status === "current") this.isOffered = false;
    });
    this.onInstalled();
  }

  /** The gyll command itself. The main process says how it went, and tells every window (AppStore). */
  async installCommand(): Promise<void> {
    this.isInstallingCommand = true;
    try {
      await window.gyshell.gyllSkill.installCommand();
    } catch (error) {
      console.error("Failed to install the gyll command", error);
    } finally {
      runInAction(() => {
        this.isInstallingCommand = false;
      });
    }
  }

  /** Not now: the same offer does not come back. */
  async decline(): Promise<void> {
    this.close();
    try {
      await window.gyshell.gyllSkill.declineOffer();
    } catch (error) {
      console.error("Failed to remember the answer about the gyll skill", error);
    }
  }

  /** Without an answer: it is asked again at the next start. */
  close(): void {
    this.isOffered = false;
    this.error = "";
  }
}
