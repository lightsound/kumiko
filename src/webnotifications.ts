// Browser-shell side of page-originated web notifications. The native webview
// owns origin consent, rate limits and tag replacement; this module performs
// the host NSH notification operation, acknowledges it to the native component,
// and keeps a small session-only diagnostic trail for the real-machine harness.
import { signal } from "nsh";
import { closeHostNotification, showHostNotification, type HostNotificationResult } from "./hostnotifications";

export type WebNotificationEvent = {
  action: "show" | "close";
  requestId?: number;
  hostId: string;
  origin?: string;
  title?: string;
  body?: string;
  silent?: boolean;
};

export type WebNotificationAck = {
  requestId: number;
  hostId: string;
  shown: boolean;
  outcome: string;
};

export type WebNotificationDiagnostic = {
  action: "show" | "close";
  hostId: string;
  origin: string;
  outcome: string;
  posted?: boolean;
  permission?: string;
  title?: string;
};

export type WebNotificationAcknowledger = (ack: WebNotificationAck) => void;

export const webNotificationDiagnostics = signal<readonly WebNotificationDiagnostic[]>([]);

const showOperations = new Map<string, Promise<HostNotificationResult>>();
const closeRequested = new Set<string>();

function recordDiagnostic(entry: WebNotificationDiagnostic) {
  webNotificationDiagnostics.set([entry, ...webNotificationDiagnostics()].slice(0, 100));
}

function nonemptyString(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

function validRequestId(value: unknown): boolean {
  return typeof value === "number" && isFinite(value);
}

function validShow(event: WebNotificationEvent): boolean {
  return nonemptyString(event.hostId) && validRequestId(event.requestId) && nonemptyString(event.title);
}

function hostOutcome(result: HostNotificationResult): string {
  if (result.posted) return "posted";
  if (result.error) return "error";
  return "not-posted";
}

function acknowledge(ack: WebNotificationAcknowledger, event: WebNotificationEvent, result: HostNotificationResult) {
  try {
    ack({
      requestId: event.requestId!,
      hostId: event.hostId,
      shown: result.posted,
      outcome: hostOutcome(result),
    });
  } catch {}
}

async function closeAfterSettled(hostId: string): Promise<boolean> {
  const operation = showOperations.get(hostId);
  if (operation) {
    try { await operation; } catch {}
  }
  return closeHostNotification(hostId);
}

function closeOutcome(closed: boolean): string {
  return closed ? "closed" : "close-unavailable";
}

function handleClose(event: WebNotificationEvent) {
  closeRequested.add(event.hostId);
  recordDiagnostic({
    action: "close",
    hostId: event.hostId,
    origin: event.origin ?? "",
    outcome: "requested",
  });
  void closeAfterSettled(event.hostId).then((closed) => {
    closeRequested.delete(event.hostId);
    recordDiagnostic({
      action: "close",
      hostId: event.hostId,
      origin: event.origin ?? "",
      outcome: closeOutcome(closed),
    });
  });
}

function showBody(event: WebNotificationEvent): string {
  return typeof event.body === "string" ? event.body : "";
}

function handleShow(event: WebNotificationEvent, ack: WebNotificationAcknowledger) {
  const operation = showHostNotification(
    event.hostId,
    event.title!,
    showBody(event),
    event.silent !== false,
  ).then((result) => {
    recordDiagnostic({
      action: "show",
      hostId: event.hostId,
      origin: event.origin ?? "",
      outcome: hostOutcome(result),
      posted: result.posted,
      permission: result.permission,
      title: event.title,
    });
    acknowledge(ack, event, result);
    return result;
  });
  showOperations.set(event.hostId, operation);
  void operation.finally(() => {
    if (showOperations.get(event.hostId) === operation) showOperations.delete(event.hostId);
  });
}

function handleCloseIfValid(event: WebNotificationEvent) {
  if (!nonemptyString(event.hostId)) return;
  handleClose(event);
}

function handleShowIfValid(event: WebNotificationEvent, ack: WebNotificationAcknowledger) {
  if (!validShow(event)) return;
  handleShow(event, ack);
}

// One native webNotification event. Malformed events are dropped in the shell
// as a second boundary even though the native emitter produces a fixed shape.
export function handleWebNotification(event: WebNotificationEvent, ack: WebNotificationAcknowledger) {
  if (event.action === "close") {
    handleCloseIfValid(event);
    return;
  }
  if (event.action === "show") handleShowIfValid(event, ack);
}
