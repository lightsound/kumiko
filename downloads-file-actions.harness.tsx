// Headless probe entry for the platform file actions used by the Downloads
// panel. It invokes only paths that must fail before any platform file-manager
// request: relative paths fail validation, and the absolute probe path is
// outside kumiko's filesystem capability grant.
import { mount, signal, Text } from "nsh";
import { openPath, revealPath } from "nsh/desktop";

const outsidePath = "/definitely/outside/kumiko-downloads-capability/file.txt";
const lines = signal<string[]>([]);

type FileAction = (path: string) => Promise<void>;

function stringValue(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function report(label: string, outcome: "resolved" | "rejected" | "thrown" | "done", error?: unknown) {
  const record = typeof error === "object" && error !== null ? error as Record<string, unknown> : {};
  lines.set([...lines(), JSON.stringify({
    label,
    outcome,
    name: stringValue(record.name),
    code: stringValue(record.code),
    permission: stringValue(record.permission),
    resource: stringValue(record.resource),
    message: stringValue(record.message),
  })]);
}

async function settle(label: string, action: FileAction, path: string) {
  let pending: Promise<void>;
  try {
    pending = action(path);
  } catch (error) {
    report(label, "thrown", error);
    return;
  }
  try {
    await pending;
    report(label, "resolved");
  } catch (error) {
    report(label, "rejected", error);
  }
}

async function run() {
  await settle("open-relative", openPath, "relative/file.txt");
  await settle("reveal-relative", revealPath, "relative/file.txt");
  await settle("open-outside", openPath, outsidePath);
  await settle("reveal-outside", revealPath, outsidePath);
  report("done", "done");
}

void run();
mount(() => <Text testID="downloads-file-action-results">{lines().join("\n")}</Text>);
