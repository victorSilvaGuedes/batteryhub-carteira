import type { BankConfig } from "./summary.ts";

export interface PluggyWebhookPayload {
  event?: string;
  eventId?: string;
  id?: string;
  itemId?: string;
  triggeredBy?: string;
  error?: { code?: string; message?: string } | string | null;
}

export interface NormalizedWebhookEvent {
  event: string;
  eventId: string | null;
  itemId: string | null;
  bankId: string | null;
  bankName: string | null;
  triggeredBy: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  shouldInvalidateCache: boolean;
  shouldRefreshCache: boolean;
  isAlertEvent: boolean;
}

const DATA_REFRESH_EVENTS = new Set([
  "item/created",
  "item/updated",
  "item/login_succeeded",
  "transactions/created",
  "transactions/updated",
  "transactions/deleted",
  "all",
]);

const ALERT_EVENTS = new Set([
  "item/error",
  "item/waiting_user_input",
]);

const CACHE_INVALIDATE_ONLY_EVENTS = new Set([
  "item/deleted",
]);

export function extractWebhookSecret(request: Request, url: URL): string {
  const customHeader =
    request.headers.get("X-Pluggy-Webhook-Secret") ??
    request.headers.get("X-Webhook-Secret");
  if (customHeader) return customHeader.trim();

  const authHeader = request.headers.get("Authorization");
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    return authHeader.slice(7).trim();
  }

  return (
    url.searchParams.get("secret") ??
    url.searchParams.get("token") ??
    ""
  ).trim();
}

export function normalizeWebhookEvent(
  payload: PluggyWebhookPayload,
  banks: BankConfig[],
): NormalizedWebhookEvent {
  const event = typeof payload.event === "string" ? payload.event.trim().toLowerCase() : "unknown";
  const itemId =
    typeof payload.itemId === "string" && payload.itemId.trim()
      ? payload.itemId.trim()
      : null;
  const matchedBank = itemId ? banks.find((b) => b.itemId === itemId) ?? null : null;

  let errorCode: string | null = null;
  let errorMessage: string | null = null;
  if (typeof payload.error === "string" && payload.error.trim()) {
    errorMessage = payload.error.trim();
  } else if (payload.error && typeof payload.error === "object") {
    errorCode = typeof payload.error.code === "string" ? payload.error.code : null;
    errorMessage = typeof payload.error.message === "string" ? payload.error.message : null;
  }

  const isRefresh =
    DATA_REFRESH_EVENTS.has(event) || event.startsWith("transactions/");
  const isAlert = ALERT_EVENTS.has(event);
  const isInvalidateOnly = CACHE_INVALIDATE_ONLY_EVENTS.has(event);

  return {
    event,
    eventId: typeof payload.eventId === "string" ? payload.eventId : (typeof payload.id === "string" ? payload.id : null),
    itemId,
    bankId: matchedBank?.id ?? null,
    bankName: matchedBank?.name ?? null,
    triggeredBy: typeof payload.triggeredBy === "string" ? payload.triggeredBy : null,
    errorCode,
    errorMessage,
    shouldInvalidateCache: isRefresh || isAlert || isInvalidateOnly,
    shouldRefreshCache: isRefresh,
    isAlertEvent: isAlert,
  };
}
