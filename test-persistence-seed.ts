// shared mechanical one-window fixture conversion for integration tests. the
// compact input keeps v4's top-level activeSpaceId/layout shape, but arrangements
// are canonical per-window data. this is deliberately independent of the
// production migrator: behavior tests seed canonical one-window v5 storage rather
// than bootstrapping through the code persistence migration tests are meant to cover.
import { SAVE_KEY_V5 } from "./src/persist";
import { browserPanelKeysInLayout } from "./src/windows";

function seedOwners(seed: any): Record<string, string> {
  const tabOwners: Record<string, string> = {};
  for (const key of new Set(browserPanelKeysInLayout(seed.layout))) {
    const tabId = key.slice(4);
    const entity = seed.tabs?.[tabId];
    if (entity && !entity.sleeping && !entity.incognito) tabOwners[tabId] = "main";
  }
  return tabOwners;
}

function v5SeedFromOneWindowShape(seed: any) {
  const arrangementsBySpace = seed.arrangementsBySpace ?? {};
  const tabOwners = seedOwners(seed);
  return {
    tabs: seed.tabs ?? {},
    spaces: (seed.spaces ?? []).map((space: any) => ({ id: space.id, name: space.name, icon: space.icon })),
    windows: [{
      id: "main",
      activeSpaceId: seed.activeSpaceId,
      layout: seed.layout ?? null,
      arrangementsBySpace,
    }],
    tabOwners,
    ...(seed.searchEngine !== undefined ? { searchEngine: seed.searchEngine } : {}),
    ...(seed.contentBlocking !== undefined ? { contentBlocking: seed.contentBlocking } : {}),
  };
}

export function v5StorageOf(oneWindowSeed: any) {
  return { [SAVE_KEY_V5]: JSON.stringify(v5SeedFromOneWindowShape(oneWindowSeed)) };
}
