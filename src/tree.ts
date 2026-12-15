import type { DockAreaLayout, DockNode } from "nsh/base";

// pure operations over the dock layout tree: walking, locating groups,
// inserting and removing panels as immutable copies. no signals, no state —
// the store drives these and owns what they cannot know.

export type Tree = DockNode;
export type SplitNode = Extract<DockNode, { type: "split" }>;
export type TabsNode = Extract<DockNode, { type: "tabs" }>;
export type TabsTree = TabsNode & { id: number };

export function isTabsTree(node: Tree): node is TabsTree {
  return node.type === "tabs" && typeof node.id === "number";
}

export function walkNodes(node: Tree | null | undefined, fn: (n: Tree, parent: Tree | null) => void, parent: Tree | null = null) {
  if (!node) return;
  fn(node, parent);
  if (node.type === "split") for (const c of node.children ?? []) walkNodes(c, fn, node);
}

export function centerOf(l: DockAreaLayout | null): Tree | null {
  return l?.center ?? null;
}

export function findGroupOfPanel(root: Tree | null | undefined, key: string): TabsTree | null {
  let found: TabsTree | null = null;
  walkNodes(root, (n) => {
    if (isTabsTree(n) && (n.panels ?? []).includes(key)) found = n;
  });
  return found;
}

export function allGroupsInCenter(l: DockAreaLayout | null): TabsTree[] {
  const out: TabsTree[] = [];
  walkNodes(centerOf(l), (n) => {
    if (isTabsTree(n)) out.push(n);
  });
  return out;
}

function withPanelInGroup(l: DockAreaLayout, groupId: number, key: string, activate: boolean): DockAreaLayout {
  const copy: DockAreaLayout = JSON.parse(JSON.stringify(l));
  walkNodes(copy.center, (n) => {
    if (n.type === "tabs" && n.id === groupId) {
      n.panels = (n.panels ?? []).filter((p: string) => p !== key);
      n.panels.push(key);
      if (activate) n.activeIndex = n.panels.length - 1;
    }
  });
  return copy;
}

// insert panel key into group (by group id), activating it. Returns new layout (immutable copy).
export function withPanelInserted(l: DockAreaLayout, groupId: number, key: string): DockAreaLayout {
  return withPanelInGroup(l, groupId, key, true);
}

// insert panel key into group (by group id) without activating it: appended
// last, the active index keeps pointing at the same panel
export function withPanelAppended(l: DockAreaLayout, groupId: number, key: string): DockAreaLayout {
  return withPanelInGroup(l, groupId, key, false);
}

export function withPanelRemoved(l: DockAreaLayout, key: string): DockAreaLayout {
  const copy: DockAreaLayout = JSON.parse(JSON.stringify(l));
  const strip = (node: Tree) => {
    if (!node) return;
    if (node.type === "tabs" && node.panels) {
      const i = node.panels.indexOf(key);
      if (i >= 0) {
        node.panels.splice(i, 1);
        if ((node.activeIndex ?? 0) >= node.panels.length) node.activeIndex = Math.max(0, node.panels.length - 1);
      }
    }
    if (node.type === "split") for (const c of node.children ?? []) strip(c);
  };
  strip(copy.center);
  for (const edge of ["left", "right", "bottom"] as const) {
    const dock = copy[edge];
    if (dock?.layout) strip(dock.layout);
  }
  return copy;
}

// extract arrangement template of a space's visible browser panels from center, in reading order
export function extractArrangement(l: DockAreaLayout | null, keys: Set<string>): string[][] {
  const out: string[][] = [];
  for (const g of allGroupsInCenter(l)) {
    const mine = (g.panels ?? []).filter((p: string) => keys.has(p));
    if (mine.length) out.push(mine);
  }
  return out;
}
