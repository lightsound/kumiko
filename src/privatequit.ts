// the count and copy truth of the private-tab quit warning. pure and leaf so
// the closeflow state machine and its tests share exactly one source, and so
// the privacy boundary is reviewable in one place: the count is the ONLY
// input, and the count is the ONLY variable in the copy.
import type { TabEntity } from "./state";

// every live tab entity carrying the incognito bit, of any kind and in any
// state. sleeping and unmounted entities count: they remain user-visible
// restorable entities for as long as the app runs, and a quit destroys them
// with no persistence at all (session saves scrub incognito tabs everywhere).
// closed tabs never count because closing an incognito tab deliberately never
// enters the reopenable closed stack. popup windows are not tab entities and
// are outside this count entirely.
export function incognitoQuitCount(allTabs: Readonly<Record<string, Pick<TabEntity, "id" | "incognito">>>): number {
  const ids = new Set<string>();
  for (const [key, entity] of Object.entries(allTabs)) {
    if (entity?.incognito !== true) continue;
    ids.add(typeof entity.id === "string" ? entity.id : key);
  }
  return ids.size;
}

export type PrivateQuitCopy = {
  title: string;
  description: string;
  cancelLabel: string;
  quitLabel: string;
};

// the dialog text. never interpolate anything but the count: no titles, no
// urls, no hosts, no favicons, no page data of any kind may cross into this
// browser-owned warning.
export function privateQuitCopy(count: number): PrivateQuitCopy {
  const single = count === 1;
  return {
    title: single ? "Quit and close private tab?" : "Quit and close private tabs?",
    description: single
      ? "1 private tab is not included in session restore. If you quit now, it will be closed and cannot be recovered."
      : `${count} private tabs are not included in session restore. If you quit now, they will be closed and cannot be recovered.`,
    cancelLabel: "Cancel",
    quitLabel: "Quit",
  };
}
