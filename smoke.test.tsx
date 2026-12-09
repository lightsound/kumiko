import { test, open, expect } from "nsh/test";

test("navigate via address bar", async () => {
  const app = await open("./App.tsx");
  await app.wait(1200);
  await app.type("id:addr", "example.com");
  await app.submit("id:addr");
  await app.wait(3000);
  console.log("TEXTS:", JSON.stringify(app.texts()).slice(0, 400));
}, 25000);

test("new tab via shortcut button, sleep, wake", async () => {
  const app = await open("./App.tsx");
  await app.wait(1200);
  console.log("boot TEXTS:", JSON.stringify(app.texts()).slice(0, 300));
}, 20000);
