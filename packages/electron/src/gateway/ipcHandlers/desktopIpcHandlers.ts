import { net, shell } from "electron";
import { isExternallyOpenableUrl } from "../../main/externalUrl";
import { fetchRemoteImage } from "../../services/remoteImageFetch";
import type {
  GyllSkillIpcRequests,
  MobileWebIpcRequests,
  SystemIpcMessages,
  SystemIpcRequests,
  ThemeIpcRequests,
  VersionIpcRequests,
} from "../ipcContract/desktopIpc";
import type {
  IpcMessageHandlers,
  IpcRequestHandlers,
} from "../ipcRegistration";
import { startFileDrag } from "./fileDrag";
import type { ElectronGatewayIpcServices } from "./services";
import { updateWindowsTitleBarTheme } from "./windowsTitleBarTheme";

/** What the desktop app does around the gateway: the OS, themes, updates, and serving the mobile web app. */
export function createDesktopIpcHandlers(
  services: Pick<
    ElectronGatewayIpcServices,
    | "imageAttachmentService"
    | "uiSettingsStore"
    | "themeStore"
    | "versionService"
    | "gyllSkillService"
    | "settingsService"
    | "agentService"
    | "mobileWebServerService"
  >,
): {
  requests: IpcRequestHandlers<
    SystemIpcRequests &
      ThemeIpcRequests &
      VersionIpcRequests &
      GyllSkillIpcRequests &
      MobileWebIpcRequests
  >;
  messages: IpcMessageHandlers<SystemIpcMessages>;
} {
  const {
    imageAttachmentService,
    themeStore,
    versionService,
    gyllSkillService,
    settingsService,
    agentService,
    mobileWebServerService,
  } = services;
  return {
    requests: {
      "system:saveImageAttachment": async (_event, payload) => {
        return await imageAttachmentService.saveImageAttachment(payload);
      },
      "system:openExternal": async (_event, url) => {
        if (isExternallyOpenableUrl(url)) {
          await shell.openExternal(url);
        }
      },
      "system:fetchRemoteImage": async (_event, url) => {
        return await fetchRemoteImage(url, (target, init) =>
          net.fetch(target, init),
        );
      },
      "gateway:isSameMachine": async () => {
        return { sameMachine: true };
      },

      "themes:openCustomConfig": async () => {
        await themeStore.openCustomThemeFile();
      },
      "themes:reloadCustom": async () => {
        const themes = await themeStore.loadCustomThemes();
        updateWindowsTitleBarTheme(services);
        return themes;
      },
      "themes:getCustom": async () => {
        return await themeStore.loadCustomThemes();
      },

      "version:getState": async () => {
        return versionService.getState();
      },
      "version:check": async () => {
        return await versionService.checkForUpdates();
      },

      "gyllSkill:getState": async () => {
        return await gyllSkillService.getState();
      },
      "gyllSkill:install": async () => {
        return await gyllSkillService.install();
      },
      "gyllSkill:declineOffer": async () => {
        await gyllSkillService.declineOffer();
      },
      "gyllSkill:installCommand": async () => {
        await gyllSkillService.installCommand();
      },

      "mobileWeb:getStatus": async () => {
        if (!mobileWebServerService) return { running: false };
        return mobileWebServerService.getStatus();
      },
      "mobileWeb:start": async () => {
        if (!mobileWebServerService)
          throw new Error("Mobile web service not available");
        const settings = settingsService.getSettings();
        const preferredPort = settings.gateway?.mobileWeb?.port ?? null;
        return await mobileWebServerService.start(preferredPort);
      },
      "mobileWeb:stop": async () => {
        if (!mobileWebServerService) return { ok: true };
        await mobileWebServerService.stop();
        return { ok: true };
      },
      "mobileWeb:setPort": async (_event, port) => {
        if (mobileWebServerService?.getStatus().running) {
          throw new Error(
            "Stop the mobile web server before changing its port",
          );
        }
        const normalizedPort =
          typeof port === "number" &&
          Number.isInteger(port) &&
          port > 0 &&
          port < 65536
            ? port
            : null;
        const currentSettings = settingsService.getSettings();
        settingsService.setSettings({
          gateway: {
            ws: currentSettings.gateway.ws,
            mobileWeb: { port: normalizedPort },
          },
        });
        agentService.updateSettings(settingsService.getSettings());
        return { ok: true };
      },
    },
    messages: {
      "system:startFileDrag": startFileDrag,
    },
  };
}
