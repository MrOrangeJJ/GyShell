import {
  commonSkillsFolder,
  inspectSkill,
  installSkill,
  MAIN_FILE,
  readSkillFacts,
  removeReplacedSkill,
  type SkillFiles,
} from "../../../cli/src/skill/skillInstaller";
import type {
  GyllSkillInstallResult,
  GyllSkillState,
} from "../gateway/ipcContract/desktopIpc";
import { isForwardAppVersionUpgrade } from "../main/CliIntegrationCore";
import type { GyllSkillOffer } from "../settings/types";

export interface GyllSkillOfferStore {
  getSettings(): { gyllSkillOffer?: GyllSkillOffer };
  setSettings(settings: { gyllSkillOffer: GyllSkillOffer }): void;
}

/** The gyll command for agents outside GyShell (PackagedCliIntegration). */
interface GyllCommand {
  ready: Promise<void>;
  isCommandMissing(): boolean;
  installCommand(): Promise<void>;
}

/**
 * The skill that teaches the agents on this computer to use gyll, in the folder they have in common: whether it is the
 * one of this GyShell, and whether to offer it. An offer that was declined comes back with the next version of GyShell
 * while there is no skill, and with the next version of the skill while there is an older one.
 */
export class GyllSkillService {
  constructor(
    private readonly offers: GyllSkillOfferStore,
    private readonly appVersion: string,
    private readonly files: () => Promise<SkillFiles>,
    private readonly command: GyllCommand,
    private readonly skillsFolder = commonSkillsFolder(),
  ) {}

  async getState(): Promise<GyllSkillState> {
    // not while the user is being asked about the command
    await this.command.ready;
    const [version, installed] = await Promise.all([
      this.readVersion(),
      inspectSkill(this.skillsFolder),
    ]);
    const isOutdated =
      installed.hasReplaced ||
      // from before there were versions
      installed.version === undefined ||
      isForwardAppVersionUpgrade(installed.version, version);
    const status = !installed.isInstalled
      ? "missing"
      : isOutdated
        ? "outdated"
        : "current";
    const declined = this.offers.getSettings().gyllSkillOffer;
    return {
      status,
      version,
      // that of the previous gyll had none
      installedVersion: installed.hasReplaced ? undefined : installed.version,
      path: installed.path,
      isCommandMissing: this.command.isCommandMissing(),
      shouldOffer:
        (status === "missing" && declined?.appVersion !== this.appVersion) ||
        (status === "outdated" && declined?.skillVersion !== version),
    };
  }

  /** Writes this GyShell's skill, unless a newer GyShell has put its own there. */
  async install(): Promise<GyllSkillInstallResult> {
    let error: string | undefined;
    try {
      const { version } = await inspectSkill(this.skillsFolder);
      const isNewer =
        version !== undefined &&
        isForwardAppVersionUpgrade(await this.readVersion(), version);
      const { leftBehind } = isNewer
        ? await removeReplacedSkill(this.skillsFolder)
        : await installSkill(await this.files(), this.skillsFolder);
      if (leftBehind) {
        error = `The old skill could not be removed: ${leftBehind.reason}`;
      }
    } catch (reason) {
      error = reason instanceof Error ? reason.message : String(reason);
    }
    return { state: await this.getState(), error };
  }

  installCommand(): Promise<void> {
    return this.command.installCommand();
  }

  async declineOffer(): Promise<void> {
    this.offers.setSettings({
      gyllSkillOffer: {
        appVersion: this.appVersion,
        skillVersion: await this.readVersion(),
      },
    });
  }

  private async readVersion(): Promise<string> {
    return readSkillFacts((await this.files())[MAIN_FILE]).version ?? "";
  }
}
