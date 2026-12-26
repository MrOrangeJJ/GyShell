import { app, BrowserWindow, nativeImage } from "electron";
import type { IpcMainEvent, NativeImage } from "electron";

const FALLBACK_DRAG_ICON_SIZE = 32;

/**
 * macOS requires `webContents.startDrag` to receive a non-empty icon. We prefer the
 * real OS file icon (via `app.getFileIcon`), and fall back to a neutral square so the
 * drag never throws when the icon cannot be resolved.
 */
const createFallbackDragIcon = (): NativeImage => {
  const side = FALLBACK_DRAG_ICON_SIZE;
  const bitmap = Buffer.alloc(side * side * 4);
  for (let offset = 0; offset < bitmap.length; offset += 4) {
    bitmap[offset] = 0x8a; // B
    bitmap[offset + 1] = 0x8a; // G
    bitmap[offset + 2] = 0x8a; // R
    bitmap[offset + 3] = 0xff; // A
  }
  return nativeImage.createFromBitmap(bitmap, { width: side, height: side });
};

const resolveDragIcon = async (filePath: string): Promise<NativeImage> => {
  try {
    const icon = await app.getFileIcon(filePath, { size: "normal" });
    if (icon && !icon.isEmpty()) return icon;
  } catch {
    // fall through to the neutral fallback icon below
  }
  return createFallbackDragIcon();
};

/**
 * Native drag-out: hand local on-disk files to the OS (Finder/desktop/other apps).
 * The renderer only sends real local absolute paths (local terminals); remote
 * entries are never routed here since their bytes are not on this machine.
 */
export async function startFileDrag(
  event: IpcMainEvent,
  filePaths: unknown,
): Promise<void> {
  const paths = Array.isArray(filePaths)
    ? filePaths.filter(
        (path): path is string =>
          typeof path === "string" && path.trim().length > 0,
      )
    : [];
  if (paths.length === 0) return;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return;
  const icon = await resolveDragIcon(paths[0]);
  if (win.isDestroyed()) return;
  try {
    win.webContents.startDrag({
      file: paths[0],
      ...(paths.length > 1 ? { files: paths } : {}),
      icon,
    });
  } catch (error) {
    console.error("[system:startFileDrag] failed to start drag:", error);
  }
}
