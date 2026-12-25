/** Made by build.mjs from material-icon-theme: file name, ending or folder name to the name of a picture. */
declare const __ICONS__: { names: Record<string, string>; endings: Record<string, string>; folders: Record<string, string>; opened: Record<string, string> };

// Object.hasOwn, because a file may be called "constructor".
const pick = (map: Record<string, string>, key: string) => (Object.hasOwn(map, key) ? map[key] : undefined);

export function iconName(path: string, dir = false, open = false): string {
  const name = path.split("/").pop()!.toLowerCase();
  if (dir) return (open ? pick(__ICONS__.opened, name) : pick(__ICONS__.folders, name)) ?? (open ? "folder-open" : "folder");
  const whole = pick(__ICONS__.names, name);
  if (whole) return whole;
  // The longest ending wins, so that "d.ts" comes before "ts".
  for (let at = name.indexOf("."); at >= 0; at = name.indexOf(".", at + 1)) {
    const found = pick(__ICONS__.endings, name.slice(at + 1));
    if (found) return found;
  }
  return "file";
}

export function icon(path: string, dir = false, open = false): HTMLImageElement {
  const img = document.createElement("img");
  img.className = "kind";
  img.src = `icons/${iconName(path, dir, open)}.svg`;
  img.alt = "";
  img.decoding = "sync";
  // Otherwise dragging would start with the picture instead of the file.
  img.draggable = false;
  return img;
}
