import { BrowserWindow } from "electron";
import { resolveTheme } from "../../../../shared/src/theme/themes";
import type { ElectronGatewayIpcServices } from "./services";

/** Windows draws the title bar buttons itself: gives them the colors of the theme in use. */
export function updateWindowsTitleBarTheme({
  uiSettingsStore,
  themeStore,
}: Pick<ElectronGatewayIpcServices, "uiSettingsStore" | "themeStore">): void {
  if (process.platform !== "win32") return;
  const uiSettings = uiSettingsStore.getSettings();
  const theme = resolveTheme(uiSettings.themeId, themeStore.getCustomThemes());
  const bg = theme.terminal.background;
  const fg = theme.terminal.foreground;
  const windows = BrowserWindow.getAllWindows();
  windows.forEach((win) => {
    if (typeof win.setTitleBarOverlay === "function") {
      win.setTitleBarOverlay({ color: bg, symbolColor: fg, height: 38 });
      win.setBackgroundColor(bg);
    }
  });
}
