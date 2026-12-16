import type { DockAreaLayout, DockNode } from "nsh/base";
import { sleepingTabIdsOf, tabIdOf, type TabEntity } from "./src/state";
import { walkNodes } from "./src/tree";
import {
  browserPanelPlacements,
  normalizeOwnershipState,
  type BrowserPanelPlacement,
  type BrowserWindowLayoutSource,
  type OwnershipNormalization,
  type OwnershipNormalizationInput,
} from "./src/windows";
import {
  normalizePersistedV5,
  sessionSnapshot,
  type PersistedWindow,
} from "./src/persist";
import {
  chance,
  failureIf,
  firstFailure,
  int,
  pick,
  rngFromSeed,
  seededFailure,
  shuffled,
  type Rng,
} from "./property-test-utils";

type SnapshotFixture = {
  allTabs: Record<string, TabEntity>;
  spaces: { id: string; name: string; icon: string }[];
  windows: PersistedWindow[];
  owners: Record<string, string>;
  privateIds: string[];
  normalIds: string[];
};

type Snapshot = ReturnType<typeof sessionSnapshot>;
type NormalizedSnapshot = NonNullable<ReturnType<typeof normalizePersistedV5>>;

function randomPanelList(rng: Rng, pool: readonly string[]): string[] {
  return Array.from({ length: int(rng, 0, 4) }, () => pick(rng, pool));
}

function randomAxis(rng: Rng): "horizontal" | "vertical" {
  if (chance(rng, 0.5)) return "horizontal";
  return "vertical";
}

function randomDockNode(rng: Rng, pool: readonly string[], depth: number, nextId: () => number): DockNode {
  if (depth <= 0 || chance(rng, 0.58)) {
    return { type: "tabs", id: nextId(), panels: randomPanelList(rng, pool), activeIndex: 0 };
  }
  const count = int(rng, 1, 3);
  const children = Array.from({ length: count }, () => randomDockNode(rng, pool, depth - 1, nextId));
  return {
    type: "split",
    id: nextId(),
    axis: randomAxis(rng),
    children,
    sizes: children.map(() => null),
  };
}

function maybeAddEdge(
  layout: DockAreaLayout,
  edge: "left" | "right" | "bottom",
  probability: number,
  rng: Rng,
  pool: readonly string[],
  nextId: () => number,
) {
  if (!chance(rng, probability)) return;
  layout[edge] = { layout: randomDockNode(rng, pool, 1, nextId), size: int(rng, 120, 260), open: chance(rng, 0.8) };
}

function randomLayout(rng: Rng, pool: readonly string[], nextId: () => number): DockAreaLayout {
  const layout = { center: randomDockNode(rng, pool, 2, nextId) } as DockAreaLayout;
  maybeAddEdge(layout, "left", 0.25, rng, pool, nextId);
  maybeAddEdge(layout, "right", 0.15, rng, pool, nextId);
  maybeAddEdge(layout, "bottom", 0.15, rng, pool, nextId);
  return layout;
}

function idAllocator(rng: Rng) {
  let next = int(rng, 1, 1000);
  return () => next++;
}

function randomOwner(rng: Rng, windowIds: readonly string[]): string {
  if (chance(rng, 0.86)) return pick(rng, windowIds);
  return `ghost-${int(rng, 0, 2)}`;
}

function addTabOwners(rng: Rng, tabIds: readonly string[], windowIds: readonly string[], owners: Record<string, string>) {
  for (const tabId of tabIds) {
    if (!chance(rng, 0.72)) continue;
    owners[tabId] = randomOwner(rng, windowIds);
  }
}

function ownershipCase(seed: number): OwnershipNormalizationInput & { windowIds: string[] } {
  const rng = rngFromSeed(seed);
  const tabIds = Array.from({ length: int(rng, 2, 7) }, (_, index) => `t${index}`);
  const sleeping = new Set(tabIds.filter(() => chance(rng, 0.18)));
  const windowIds = ["main", "win2", "win3"].slice(0, int(rng, 1, 3));
  const missingKeys = Array.from({ length: int(rng, 0, 2) }, (_, index) => `tab:missing${index}`);
  const pool = [...tabIds.map((id) => `tab:${id}`), ...missingKeys, "tabs", "favorites", "history"];
  const nextId = idAllocator(rng);
  const windows = windowIds.map((id) => ({
    id,
    layout: chance(rng, 0.15) ? null : randomLayout(rng, pool, nextId),
  }));
  const owners: Record<string, string> = {};
  addTabOwners(rng, tabIds, windowIds, owners);
  if (chance(rng, 0.35)) owners[`missing-owner-${int(rng, 0, 2)}`] = pick(rng, windowIds);
  return { windows, owners, tabIds: new Set(tabIds), sleepingTabIds: sleeping, windowIds };
}

function panelsOfNode(node: DockNode): string[] {
  if (node.type !== "tabs") return [];
  return node.panels ?? [];
}

function includePanelKey(key: string, browserOnly: boolean): boolean {
  if (!browserOnly) return true;
  return tabIdOf(key) !== null;
}

function edgeLayout(layout: DockAreaLayout, edge: "left" | "right" | "bottom"): DockNode | null {
  const dock = layout[edge];
  if (!dock) return null;
  return dock.layout;
}

function panelSequence(layout: DockAreaLayout | null, browserOnly: boolean): string[] {
  const keys: string[] = [];
  if (!layout) return keys;
  const collect = (node: DockNode) => {
    keys.push(...panelsOfNode(node).filter((key) => includePanelKey(key, browserOnly)));
  };
  walkNodes(layout.center, collect);
  for (const edge of ["left", "right", "bottom"] as const) walkNodes(edgeLayout(layout, edge), collect);
  return keys;
}

function normalizedSources(input: OwnershipNormalizationInput, normalized: OwnershipNormalization): BrowserWindowLayoutSource[] {
  return input.windows.map((window) => ({ id: window.id, layout: normalized.layouts[window.id] ?? null }));
}

function ownerEntryFailure(
  input: OwnershipNormalizationInput,
  windowIds: ReadonlySet<string>,
  tabId: string,
  owner: string,
): string | null {
  return firstFailure([
    failureIf(!input.tabIds.has(tabId), `owner for missing tab ${tabId}`),
    failureIf(input.sleepingTabIds?.has(tabId) === true, `owner for sleeping tab ${tabId}`),
    failureIf(!windowIds.has(owner), `owner ${owner} for ${tabId} is not a live window`),
  ]);
}

function ownerInvariantFailure(input: OwnershipNormalizationInput, normalized: OwnershipNormalization): string | null {
  const windowIds = new Set(input.windows.map((window) => window.id));
  for (const [tabId, owner] of Object.entries(normalized.owners)) {
    const failure = ownerEntryFailure(input, windowIds, tabId, owner);
    if (failure) return failure;
  }
  return null;
}

function hostWindowId(places: BrowserPanelPlacement[]): string | undefined {
  if (places.length === 0) return undefined;
  return places[0].windowId;
}

function placementEntryFailure(
  input: OwnershipNormalizationInput,
  normalized: OwnershipNormalization,
  key: string,
  places: BrowserPanelPlacement[],
): string | null {
  const tabId = tabIdOf(key);
  if (!tabId) return `non-browser key ${key} appeared as a browser placement`;
  const host = hostWindowId(places);
  const owner = normalized.owners[tabId];
  return firstFailure([
    failureIf(!input.tabIds.has(tabId), `missing tab ${tabId} remains mounted`),
    failureIf(input.sleepingTabIds?.has(tabId) === true, `sleeping tab ${tabId} remains mounted`),
    failureIf(places.length !== 1, `${key} has ${places.length} placements`),
    failureIf(owner !== host, `${key} is hosted by ${host} but owned by ${owner}`),
  ]);
}

function placementInvariantFailure(input: OwnershipNormalizationInput, normalized: OwnershipNormalization): string | null {
  const placements = browserPanelPlacements(normalizedSources(input, normalized));
  for (const [key, places] of placements) {
    const failure = placementEntryFailure(input, normalized, key, places);
    if (failure) return failure;
  }
  return null;
}

function normalizedLayout(normalized: OwnershipNormalization, windowId: string): DockAreaLayout | null {
  return normalized.layouts[windowId] ?? null;
}

function toolPanelInvariantFailure(input: OwnershipNormalizationInput, normalized: OwnershipNormalization): string | null {
  for (const window of input.windows) {
    const beforeTools = panelSequence(window.layout, false).filter((key) => !tabIdOf(key));
    const afterTools = panelSequence(normalizedLayout(normalized, window.id), false).filter((key) => !tabIdOf(key));
    if (JSON.stringify(beforeTools) !== JSON.stringify(afterTools)) return `tool panels changed in ${window.id}`;
  }
  return null;
}

function normalizationFindingCount(normalized: OwnershipNormalization): number {
  return normalized.staleOwnerTabIds.length
    + normalized.stalePanelKeys.length
    + normalized.duplicatePanelKeys.length
    + normalized.conflictPanelKeys.length;
}

function idempotenceInvariantFailure(input: OwnershipNormalizationInput, normalized: OwnershipNormalization): string | null {
  const secondInput: OwnershipNormalizationInput = {
    windows: normalizedSources(input, normalized),
    owners: normalized.owners,
    tabIds: input.tabIds,
    sleepingTabIds: input.sleepingTabIds,
  };
  const second = normalizeOwnershipState(secondInput);
  return firstFailure([
    failureIf(second.changed, "normalization is not idempotent"),
    failureIf(normalizationFindingCount(second) !== 0, "second normalization still reports findings"),
  ]);
}

function ownershipInvariantFailure(input: OwnershipNormalizationInput, normalized: OwnershipNormalization): string | null {
  return firstFailure([
    ownerInvariantFailure(input, normalized),
    placementInvariantFailure(input, normalized),
    toolPanelInvariantFailure(input, normalized),
    idempotenceInvariantFailure(input, normalized),
  ]);
}

function ownershipSeedFailure(seed: number): string | null {
  const input = ownershipCase(seed);
  const before = JSON.stringify({ windows: input.windows, owners: input.owners });
  const normalized = normalizeOwnershipState(input);
  const after = JSON.stringify({ windows: input.windows, owners: input.owners });
  return firstFailure([
    failureIf(before !== after, "normalization mutated its input"),
    ownershipInvariantFailure(input, normalized),
  ]);
}

export function ownershipPropertyFailure(seedCount = 256): string | null {
  return seededFailure(seedCount, ownershipSeedFailure);
}

function snapshotEntity(id: string, incognito: boolean, rng: Rng): TabEntity {
  const marker = incognito ? `private-${id}` : id;
  return {
    id,
    url: `https://${marker}.example`,
    title: marker,
    kind: "normal",
    spaceId: "s1",
    sleeping: chance(rng, 0.16),
    scrollY: 0,
    lastActiveAt: int(rng, 1, 1000),
    order: int(rng, 1, 1000),
    favicon: "",
    ...(incognito ? { incognito: true } : {}),
  };
}

function snapshotArrangements(rng: Rng, spaces: readonly { id: string }[], pool: readonly string[]): Record<string, string[][]> {
  const arrangementsBySpace: Record<string, string[][]> = {};
  for (const space of spaces) {
    if (!chance(rng, 0.7)) continue;
    arrangementsBySpace[space.id] = Array.from({ length: int(rng, 1, 2) }, () => randomPanelList(rng, pool));
  }
  return arrangementsBySpace;
}

function snapshotWindows(
  rng: Rng,
  windowIds: readonly string[],
  spaces: readonly { id: string; name: string; icon: string }[],
  pool: readonly string[],
  nextId: () => number,
): PersistedWindow[] {
  return windowIds.map((id) => ({
    id,
    activeSpaceId: pick(rng, spaces).id,
    layout: chance(rng, 0.1) ? null : randomLayout(rng, pool, nextId),
    arrangementsBySpace: snapshotArrangements(rng, spaces, pool),
  }));
}

function snapshotOwners(rng: Rng, normalIds: readonly string[], privateIds: readonly string[], windowIds: readonly string[]): Record<string, string> {
  const owners: Record<string, string> = {};
  for (const id of shuffled(rng, [...normalIds, ...privateIds])) {
    if (chance(rng, 0.8)) owners[id] = pick(rng, windowIds);
  }
  return owners;
}

function snapshotCase(seed: number): SnapshotFixture {
  const rng = rngFromSeed(seed * 7919);
  const normalIds = Array.from({ length: int(rng, 2, 5) }, (_, index) => `n${index}`);
  const privateIds = Array.from({ length: int(rng, 1, 3) }, (_, index) => `p${index}`);
  const allTabs: Record<string, TabEntity> = {};
  for (const id of normalIds) allTabs[id] = snapshotEntity(id, false, rng);
  for (const id of privateIds) allTabs[id] = snapshotEntity(id, true, rng);
  const spaces = [
    { id: "s1", name: "Main", icon: "H" },
    { id: "s2", name: "Second", icon: "S" },
  ];
  const windowIds = ["main", "win2"].slice(0, int(rng, 1, 2));
  const pool = [
    ...normalIds.map((id) => `tab:${id}`),
    ...privateIds.map((id) => `tab:${id}`),
    "tab:missing",
    "tabs",
    "favorites",
  ];
  const windows = snapshotWindows(rng, windowIds, spaces, pool, idAllocator(rng));
  return { allTabs, spaces, windows, owners: snapshotOwners(rng, normalIds, privateIds, windowIds), privateIds, normalIds };
}

function privateSnapshotEntryFailure(serialized: string, snapshot: Snapshot, id: string): string | null {
  return firstFailure([
    failureIf(serialized.includes(`private-${id}`), `private tab ${id} marker leaked into the snapshot`),
    failureIf(serialized.includes(`tab:${id}`), `private tab ${id} key leaked into the snapshot`),
    failureIf(!!snapshot.tabs[id], `private entity ${id} remained`),
    failureIf(!!snapshot.tabOwners[id], `private owner ${id} remained`),
  ]);
}

function snapshotPrivacyLeakFailure(snapshot: Snapshot, privateIds: readonly string[]): string | null {
  const serialized = JSON.stringify(snapshot);
  for (const id of privateIds) {
    const failure = privateSnapshotEntryFailure(serialized, snapshot, id);
    if (failure) return failure;
  }
  return null;
}

function normalizedPrivacyLeakFailure(normalized: NormalizedSnapshot, privateIds: readonly string[]): string | null {
  const normalizedText = JSON.stringify(normalized);
  for (const id of privateIds) {
    const failure = firstFailure([
      failureIf(normalizedText.includes(`private-${id}`), `private tab ${id} marker leaked after normalization`),
      failureIf(normalizedText.includes(`tab:${id}`), `private tab ${id} key leaked after normalization`),
    ]);
    if (failure) return failure;
  }
  return null;
}

function snapshotOwnershipInput(normalized: NormalizedSnapshot): OwnershipNormalizationInput {
  return {
    windows: normalized.windows.map((window) => ({ id: window.id, layout: window.layout })),
    owners: normalized.tabOwners,
    tabIds: new Set(Object.keys(normalized.tabs)),
    sleepingTabIds: sleepingTabIdsOf(normalized.tabs),
  };
}

function normalizedSnapshotFailure(normalized: NormalizedSnapshot | null, fixture: SnapshotFixture): string | null {
  if (!normalized) return "a sessionSnapshot did not normalize as v5";
  const ownershipInput = snapshotOwnershipInput(normalized);
  return firstFailure([
    normalizedPrivacyLeakFailure(normalized, fixture.privateIds),
    ownershipInvariantFailure(ownershipInput, normalizeOwnershipState(ownershipInput)),
  ]);
}

function snapshotSeedFailure(seed: number): string | null {
  const fixture = snapshotCase(seed);
  const before = JSON.stringify({ tabs: fixture.allTabs, windows: fixture.windows, owners: fixture.owners });
  const snapshot = sessionSnapshot(fixture.allTabs, fixture.spaces, fixture.windows, fixture.owners, "google", true);
  const after = JSON.stringify({ tabs: fixture.allTabs, windows: fixture.windows, owners: fixture.owners });
  const snapshotFailure = firstFailure([
    failureIf(before !== after, "sessionSnapshot mutated its input"),
    snapshotPrivacyLeakFailure(snapshot, fixture.privateIds),
    failureIf(Object.keys(snapshot.tabs).length !== fixture.normalIds.length, "non-private entities were lost"),
  ]);
  if (snapshotFailure) return snapshotFailure;
  return normalizedSnapshotFailure(normalizePersistedV5(snapshot), fixture);
}

export function snapshotPrivacyPropertyFailure(seedCount = 192): string | null {
  return seededFailure(seedCount, snapshotSeedFailure);
}
