import { test, open, expect } from "nsh/test";
import { nextSearchEngine, normalizeUrl, searchEngineIdFrom, searchUrlFor } from "./src/searchengine";
import { v5StorageOf } from "./test-persistence-seed";

const SAVE_KEY = "kumiko-state-v5";

test("search engine templates encode queries for every preset", () => {
  expect(searchUrlFor("google", "hello world")).toBe("https://www.google.com/search?q=hello%20world");
  expect(searchUrlFor("duckduckgo", "a+b&c")).toBe("https://duckduckgo.com/?q=a%2Bb%26c");
  expect(searchUrlFor("bing", "kumiko browser")).toBe("https://www.bing.com/search?q=kumiko%20browser");
});

test("address input classification keeps scheme and domain behavior unchanged", () => {
  expect(normalizeUrl("", "duckduckgo")).toBe("");
  expect(normalizeUrl(" https://a.example/x ", "duckduckgo")).toBe("https://a.example/x");
  expect(normalizeUrl("mailto:a@b.c", "duckduckgo")).toBe("mailto:a@b.c");
  expect(normalizeUrl("example.com", "bing")).toBe("https://example.com");
  expect(normalizeUrl("hello world", "bing")).toBe("https://www.bing.com/search?q=hello%20world");
  expect(normalizeUrl("hello world", "google")).toBe("https://www.google.com/search?q=hello%20world");
});

test("engine cycling and persisted-id sanitizing stay inside the presets", () => {
  expect(nextSearchEngine("google")).toBe("duckduckgo");
  expect(nextSearchEngine("duckduckgo")).toBe("bing");
  expect(nextSearchEngine("bing")).toBe("google");
  expect(searchEngineIdFrom({ searchEngine: "bing" })).toBe("bing");
  expect(searchEngineIdFrom({ searchEngine: "ask" })).toBe("google");
  expect(searchEngineIdFrom(null)).toBe("google");
});

test("the palette shows the persisted engine and cycling saves the next one", async () => {
  const app = await open("./App.tsx", {
    width: 1200, height: 800, platform: "macos",
    storage: v5StorageOf({
      searchEngine: "duckduckgo",
      tabs: {},
      spaces: [{ id: "s1", name: "Main", icon: "🏠", arrangement: null }],
      activeSpaceId: "s1",
      layout: null,
    }),
  });
  await app.wait(1200);
  await app.keyboard.press("mod+t");
  await app.wait(500);
  expect(app.shows("text:Search Engine: DuckDuckGo")).toBe(true);
  expect(app.shows("text:Save Page as PDF")).toBe(true);
  await app.press("Search Engine: DuckDuckGo");
  await app.wait(900);
  expect(JSON.parse(app.storage()[SAVE_KEY] ?? "{}").searchEngine).toBe("bing");
}, 30000);
