// shared mechanical v4-shaped fixture conversion for integration tests. this
// is deliberately independent of the production migrator: behavior tests seed
// canonical one-window v5 storage rather than bootstrapping through the code
// persistence migration tests are meant to cover.
import { SAVE_KEY_V5 } from "./src/persist";
import { browserPanelKeysInLayout } from "./src/windows";

function seedArrangements(spaces: any[]): Record<string, string[][]> {
  return Object.fromEntries(
    spaces
      .filter((space) => space.arrangement?.length)
      .map((space) => [space.id, space.arrangement]),
  );
}

function seedOwners(v4: any): Record<string, string> {
  const tabOwners: Record<string, string> = {};
  for (const key of new Set(browserPanelKeysInLayout(v4.layout))) {
    const tabId = key.slice(4);
    const entity = v4.tabs?.[tabId];
    if (entity && !entity.sleeping && !entity.incognito) tabOwners[tabId] = "main";
  }
  return tabOwners;
}

function v5SeedFromV4Shape(v4: any) {
  const arrangementsBySpace = seedArrangements(v4.spaces ?? []);
  const tabOwners = seedOwners(v4);
  return {
    tabs: v4.tabs ?? {},
    spaces: (v4.spaces ?? []).map((space: any) => ({ id: space.id, name: space.name, icon: space.icon })),
    windows: [{
      id: "main",
      activeSpaceId: v4.activeSpaceId,
      layout: v4.layout ?? null,
      arrangementsBySpace,
    }],
    tabOwners,
    ...(v4.searchEngine !== undefined ? { searchEngine: v4.searchEngine } : {}),
    ...(v4.contentBlocking !== undefined ? { contentBlocking: v4.contentBlocking } : {}),
  };
}

export function v5StorageOf(v4ShapedSeed: any) {
  return { [SAVE_KEY_V5]: JSON.stringify(v5SeedFromV4Shape(v4ShapedSeed)) };
}
