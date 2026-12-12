// The app's host-notification permission and show/close calls, shared by
// download completion notices and page-originated web notifications. Permission
// is requested at most once per app run; a refusal or an unsupported dev host
// only makes the result false, never an exception escaping into page plumbing.
import { Notifications, type NotificationPermission } from "nsh";

export type HostNotificationResult = {
  posted: boolean;
  permission: NotificationPermission | "error";
  error?: string;
};

let permissionPromise: Promise<NotificationPermission | "error"> | null = null;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function shouldRequestPermission(permission: NotificationPermission): boolean {
  return permission === "default";
}

async function resolveHostPermission(): Promise<NotificationPermission | "error"> {
  try {
    let permission = await Notifications.permission();
    if (shouldRequestPermission(permission)) {
      permission = await Notifications.requestPermission();
    }
    return permission;
  } catch {
    return "error";
  }
}

function hostPermission(): Promise<NotificationPermission | "error"> {
  if (!permissionPromise) permissionPromise = resolveHostPermission();
  return permissionPromise;
}

export async function showHostNotification(
  id: string,
  title: string,
  body: string,
  silent = true,
): Promise<HostNotificationResult> {
  const permission = await hostPermission();
  try {
    const posted = await Notifications.show({ id, title, body, silent });
    return { posted, permission };
  } catch (error) {
    return { posted: false, permission, error: errorText(error) };
  }
}

export async function closeHostNotification(id: string): Promise<boolean> {
  try {
    await Notifications.close(id);
    return true;
  } catch {
    return false;
  }
}
