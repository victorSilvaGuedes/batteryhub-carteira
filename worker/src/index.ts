import {
  aggregateInvestments,
  type InvestmentFetchResult,
  type InvestmentsResponse,
  type PluggyInvestment,
} from "./investments.ts";
import {
  aggregateSummary,
  type BankConfig,
  type BankFetchResult,
  type PluggyAccount,
  type PluggyBill,
  type PluggyTransaction,
  type SummaryResponse,
} from "./summary.ts";
import {
  extractWebhookSecret,
  normalizeWebhookEvent,
  type PluggyWebhookPayload,
} from "./webhook.ts";

export interface Env {
  PLUGGY_CLIENT_ID: string;
  PLUGGY_CLIENT_SECRET: string;
  WIDGET_TOKEN: string;
  PLUGGY_WEBHOOK_SECRET?: string;
  ITEM_NUBANK: string;
  ITEM_PICPAY: string;
  ITEM_MERCADO_PAGO: string;
  ITEM_BRADESCARD: string;
  TIMEZONE?: string;
}

const PLUGGY_BASE_URL = "https://api.pluggy.ai";
const CACHE_TTL_SECONDS = 900; // 15 min
const PLUGGY_API_KEY_TTL_SECONDS = 6000; // 1h40m (Pluggy keys expire in ~2h)
const SUMMARY_CACHE_KEY = "https://faturas-widget.internal/cache/summary-v9";
const INVESTMENTS_CACHE_KEY = "https://faturas-widget.internal/cache/investments-v4";
const PLUGGY_API_KEY_CACHE_KEY = "https://faturas-widget.internal/cache/pluggy-api-key-v1";
const STALE_ITEM_THRESHOLD_MS = 26 * 60 * 60 * 1000; // 24h auto-sync cadence + 2h grace
const UNHEALTHY_ITEM_STATUSES = new Set(["LOGIN_ERROR", "WAITING_USER_INPUT", "OUTDATED"]);

function logJson(event: string, data: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ event, ts: new Date().toISOString(), ...data }));
}

function getBanks(env: Env): BankConfig[] {
  return [
    { id: "nubank", name: "Nubank", color: "#820AD1", itemId: env.ITEM_NUBANK },
    { id: "picpay", name: "PicPay", color: "#21C25E", itemId: env.ITEM_PICPAY },
    { id: "mercadopago", name: "Mercado Pago", color: "#009EE3", itemId: env.ITEM_MERCADO_PAGO },
    { id: "bradescard", name: "Bradescard (Amazon)", color: "#CC092F", itemId: env.ITEM_BRADESCARD },
  ];
}

function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

function isAuthorized(request: Request, env: Env, url: URL): boolean {
  if (!env.WIDGET_TOKEN) return false;
  const headerToken = request.headers.get("X-Widget-Token");
  const queryToken = url.searchParams.get("token");
  const provided = headerToken ?? queryToken ?? "";
  return provided.length > 0 && timingSafeEqual(provided, env.WIDGET_TOKEN);
}

function isWebhookAuthorized(request: Request, env: Env, url: URL): boolean {
  const expected = env.PLUGGY_WEBHOOK_SECRET || env.WIDGET_TOKEN;
  if (!expected) return false;
  const provided = extractWebhookSecret(request, url);
  return provided.length > 0 && timingSafeEqual(provided, expected);
}

async function fetchFreshPluggyApiKey(env: Env): Promise<string> {
  const res = await fetch(`${PLUGGY_BASE_URL}/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      clientId: env.PLUGGY_CLIENT_ID,
      clientSecret: env.PLUGGY_CLIENT_SECRET,
    }),
  });

  if (!res.ok) {
    logJson("pluggy_auth_failed", { status: res.status });
    throw new Error(`Pluggy auth failed (${res.status})`);
  }

  const data = (await res.json()) as { apiKey?: string };
  if (!data.apiKey) {
    logJson("pluggy_auth_missing_key");
    throw new Error("Pluggy auth response missing apiKey");
  }

  const cache = caches.default;
  const cacheReq = new Request(PLUGGY_API_KEY_CACHE_KEY, { method: "GET" });
  await cache.put(
    cacheReq,
    Response.json(
      { apiKey: data.apiKey },
      { headers: { "Cache-Control": `public, max-age=${PLUGGY_API_KEY_TTL_SECONDS}` } },
    ),
  );
  logJson("pluggy_auth_refreshed");
  return data.apiKey;
}

async function getPluggyApiKey(env: Env, forceRefresh = false): Promise<string> {
  const cache = caches.default;
  const cacheReq = new Request(PLUGGY_API_KEY_CACHE_KEY, { method: "GET" });

  if (!forceRefresh) {
    const cached = await cache.match(cacheReq);
    if (cached) {
      const data = (await cached.json().catch(() => null)) as { apiKey?: string } | null;
      if (data?.apiKey) {
        logJson("pluggy_auth_cache_hit");
        return data.apiKey;
      }
    }
  } else {
    await cache.delete(cacheReq);
  }

  return fetchFreshPluggyApiKey(env);
}

interface PluggyItemStatus {
  status?: string;
  executionStatus?: string;
  error?: { code?: string; message?: string } | null;
  lastUpdatedAt?: string;
  updatedAt?: string;
  nextAutoSyncAt?: string;
}

function formatItemSyncError(itemRes: PluggyItemStatus | null): string | null {
  const err = itemRes?.error;
  if (!err) return null;
  const code = typeof err.code === "string" ? err.code.trim() : "";
  const message = typeof err.message === "string" ? err.message.trim() : "";
  if (code && message) return `${code}: ${message}`;
  return code || message || null;
}

function logItemHealthIfNeeded(bank: BankConfig, data: PluggyItemStatus): void {
  const status = data.status ?? null;
  const executionStatus = data.executionStatus ?? null;
  const syncError = formatItemSyncError(data);
  const lastUpdatedAt = data.lastUpdatedAt ?? data.updatedAt ?? null;
  const ageMs = lastUpdatedAt ? Date.now() - Date.parse(lastUpdatedAt) : null;
  const isStale = ageMs !== null && Number.isFinite(ageMs) && ageMs > STALE_ITEM_THRESHOLD_MS;
  const isUnhealthyStatus = status !== null && UNHEALTHY_ITEM_STATUSES.has(status);

  if (isUnhealthyStatus || syncError || isStale) {
    logJson("pluggy_item_health_issue", {
      bankId: bank.id,
      itemId: bank.itemId,
      status,
      executionStatus,
      syncError,
      lastUpdatedAt,
      ageHours: ageMs !== null && Number.isFinite(ageMs) ? Math.round(ageMs / 3_600_000) : null,
      nextAutoSyncAt: data.nextAutoSyncAt ?? null,
    });
  }
}

interface PluggyContext {
  env: Env;
  apiKey: string;
  refreshed: boolean;
  itemStatusPromises?: Map<string, Promise<PluggyItemStatus | null>>;
}

function getItemStatusCacheKey(itemId: string): string {
  return `https://faturas-widget.internal/cache/item-status-v1/${encodeURIComponent(itemId)}`;
}

function fetchItemStatus(bank: BankConfig, pluggy: PluggyContext): Promise<PluggyItemStatus | null> {
  if (!pluggy.itemStatusPromises) {
    pluggy.itemStatusPromises = new Map();
  }
  const existing = pluggy.itemStatusPromises.get(bank.itemId);
  if (existing) return existing;

  const promise = (async (): Promise<PluggyItemStatus | null> => {
    const cache = caches.default;
    const cacheReq = new Request(getItemStatusCacheKey(bank.itemId), { method: "GET" });
    const cached = await cache.match(cacheReq);
    if (cached) {
      return (await cached.json().catch(() => null)) as PluggyItemStatus | null;
    }

    try {
      const data = await pluggyGet<PluggyItemStatus>(
        `/items/${encodeURIComponent(bank.itemId)}`,
        pluggy,
      );
      logItemHealthIfNeeded(bank, data);
      await cache.put(
        cacheReq,
        Response.json(data, {
          headers: { "Cache-Control": `public, max-age=${CACHE_TTL_SECONDS}` },
        }),
      );
      return data;
    } catch (err) {
      logJson("pluggy_item_status_error", {
        bankId: bank.id,
        itemId: bank.itemId,
        message: err instanceof Error ? err.message : "Erro ao consultar status",
      });
      return null;
    }
  })();

  pluggy.itemStatusPromises.set(bank.itemId, promise);
  return promise;
}

async function pluggyGet<T>(path: string, ctx: PluggyContext): Promise<T> {
  let res = await fetch(`${PLUGGY_BASE_URL}${path}`, {
    headers: {
      "Content-Type": "application/json",
      "X-API-KEY": ctx.apiKey,
    },
  });

  if (res.status === 401 && !ctx.refreshed) {
    logJson("pluggy_api_key_expired_retry", { path });
    ctx.refreshed = true;
    ctx.apiKey = await getPluggyApiKey(ctx.env, true);
    res = await fetch(`${PLUGGY_BASE_URL}${path}`, {
      headers: {
        "Content-Type": "application/json",
        "X-API-KEY": ctx.apiKey,
      },
    });
  }

  if (!res.ok) {
    logJson("pluggy_http_error", { path, status: res.status });
    throw new Error(`Pluggy GET ${path} failed (${res.status})`);
  }
  return (await res.json()) as T;
}

async function fetchBankData(bank: BankConfig, pluggy: PluggyContext): Promise<BankFetchResult> {
  if (!bank.itemId) {
    return { bank, accounts: [], billsByAccountId: {}, error: "itemId vazio" };
  }

  try {
    const [accRes, itemRes] = await Promise.all([
      pluggyGet<{ results?: PluggyAccount[] }>(
        `/accounts?itemId=${encodeURIComponent(bank.itemId)}`,
        pluggy,
      ),
      fetchItemStatus(bank, pluggy),
    ]);
    const syncStatus = itemRes?.status ?? null;
    const executionStatus = itemRes?.executionStatus ?? null;
    const syncError = formatItemSyncError(itemRes);
    const lastUpdatedAt = itemRes?.lastUpdatedAt ?? itemRes?.updatedAt ?? null;
    const nextAutoSyncAt = itemRes?.nextAutoSyncAt ?? null;
    const accounts = accRes.results ?? [];
    const creditAccounts = accounts.filter((a) => a.type === "CREDIT");

    const billsByAccountId: Record<string, PluggyBill[]> = {};
    const transactionsByAccountId: Record<string, PluggyTransaction[]> = {};
    await Promise.all(
      creditAccounts.map(async (acc) => {
        const [billRes, txRes] = await Promise.allSettled([
          pluggyGet<{ results?: PluggyBill[] }>(
            `/bills?accountId=${encodeURIComponent(acc.id)}`,
            pluggy,
          ),
          pluggyGet<{ results?: PluggyTransaction[] }>(
            `/v2/transactions?accountId=${encodeURIComponent(acc.id)}`,
            pluggy,
          ),
        ]);
        if (billRes.status === "fulfilled") {
          billsByAccountId[acc.id] = billRes.value.results ?? [];
        } else {
          billsByAccountId[acc.id] = [];
          logJson("pluggy_bills_error", {
            bankId: bank.id,
            accountId: acc.id,
            message: billRes.reason instanceof Error ? billRes.reason.message : "Erro ao consultar faturas",
          });
        }
        if (txRes.status === "fulfilled") {
          transactionsByAccountId[acc.id] = txRes.value.results ?? [];
        } else {
          logJson("pluggy_transactions_error", {
            bankId: bank.id,
            accountId: acc.id,
            message: txRes.reason instanceof Error ? txRes.reason.message : "Erro ao consultar transações",
          });
        }
      }),
    );

    return {
      bank,
      accounts,
      billsByAccountId,
      transactionsByAccountId,
      syncStatus,
      executionStatus,
      syncError,
      lastUpdatedAt,
      nextAutoSyncAt,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Erro ao consultar banco";
    logJson("pluggy_bank_error", { bankId: bank.id, itemId: bank.itemId, message });
    return {
      bank,
      accounts: [],
      billsByAccountId: {},
      error: message,
    };
  }
}

async function buildLiveSummary(env: Env, sharedPluggy?: PluggyContext): Promise<SummaryResponse> {
  const pluggy: PluggyContext = sharedPluggy ?? {
    env,
    apiKey: await getPluggyApiKey(env),
    refreshed: false,
    itemStatusPromises: new Map(),
  };
  const banks = getBanks(env);
  const settled = await Promise.allSettled(banks.map((b) => fetchBankData(b, pluggy)));

  const results: BankFetchResult[] = settled.map((item, idx) => {
    if (item.status === "fulfilled") return item.value;
    return {
      bank: banks[idx],
      accounts: [],
      billsByAccountId: {},
      error: item.reason instanceof Error ? item.reason.message : "Falha inesperada",
    };
  });

  return aggregateSummary(results, new Date(), env.TIMEZONE ?? "America/Sao_Paulo");
}

async function fetchBankInvestments(bank: BankConfig, pluggy: PluggyContext): Promise<InvestmentFetchResult> {
  if (!bank.itemId) {
    return { bank, investments: [], error: "itemId vazio" };
  }

  try {
    const [res, itemRes] = await Promise.all([
      pluggyGet<{ results?: PluggyInvestment[] }>(
        `/v2/investments?itemId=${encodeURIComponent(bank.itemId)}`,
        pluggy,
      ),
      fetchItemStatus(bank, pluggy),
    ]);
    return {
      bank,
      investments: res.results ?? [],
      syncStatus: itemRes?.status ?? null,
      executionStatus: itemRes?.executionStatus ?? null,
      syncError: formatItemSyncError(itemRes),
      lastUpdatedAt: itemRes?.lastUpdatedAt ?? itemRes?.updatedAt ?? null,
      nextAutoSyncAt: itemRes?.nextAutoSyncAt ?? null,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Erro ao consultar investimentos";
    logJson("pluggy_investments_bank_error", { bankId: bank.id, itemId: bank.itemId, message });
    return {
      bank,
      investments: [],
      error: message,
    };
  }
}

async function buildLiveInvestments(env: Env, sharedPluggy?: PluggyContext): Promise<InvestmentsResponse> {
  const pluggy: PluggyContext = sharedPluggy ?? {
    env,
    apiKey: await getPluggyApiKey(env),
    refreshed: false,
    itemStatusPromises: new Map(),
  };
  const banks = getBanks(env);
  const settled = await Promise.allSettled(banks.map((b) => fetchBankInvestments(b, pluggy)));

  const results: InvestmentFetchResult[] = settled.map((item, idx) => {
    if (item.status === "fulfilled") return item.value;
    return {
      bank: banks[idx],
      investments: [],
      error: item.reason instanceof Error ? item.reason.message : "Falha inesperada",
    };
  });

  return aggregateInvestments(results, new Date());
}

async function invalidateCaches(env: Env, itemId?: string | null): Promise<void> {
  const cache = caches.default;
  const itemIds = itemId
    ? [itemId]
    : getBanks(env)
        .map((b) => b.itemId)
        .filter(Boolean);

  await Promise.all([
    cache.delete(new Request(SUMMARY_CACHE_KEY, { method: "GET" })),
    cache.delete(new Request(INVESTMENTS_CACHE_KEY, { method: "GET" })),
    ...itemIds.map((id) => cache.delete(new Request(getItemStatusCacheKey(id), { method: "GET" }))),
  ]);
}

async function warmCaches(env: Env): Promise<void> {
  const cache = caches.default;
  const started = Date.now();
  const sharedPluggy: PluggyContext = {
    env,
    apiKey: await getPluggyApiKey(env),
    refreshed: false,
    itemStatusPromises: new Map(),
  };
  const [summaryRes, investmentsRes] = await Promise.allSettled([
    buildLiveSummary(env, sharedPluggy),
    buildLiveInvestments(env, sharedPluggy),
  ]);

  if (summaryRes.status === "fulfilled") {
    await cache.put(
      new Request(SUMMARY_CACHE_KEY, { method: "GET" }),
      Response.json(summaryRes.value, {
        status: 200,
        headers: { "Cache-Control": `public, max-age=${CACHE_TTL_SECONDS}` },
      }),
    );
  }
  if (investmentsRes.status === "fulfilled") {
    await cache.put(
      new Request(INVESTMENTS_CACHE_KEY, { method: "GET" }),
      Response.json(investmentsRes.value, {
        status: 200,
        headers: { "Cache-Control": `public, max-age=${CACHE_TTL_SECONDS}` },
      }),
    );
  }

  logJson("pluggy_webhook_cache_warmed", {
    durationMs: Date.now() - started,
    summaryOk: summaryRes.status === "fulfilled",
    investmentsOk: investmentsRes.status === "fulfilled",
  });
}

async function handlePluggyWebhook(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  url: URL,
): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }

  if (!isWebhookAuthorized(request, env, url)) {
    logJson("webhook_auth_rejected", { path: url.pathname });
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  let payload: PluggyWebhookPayload;
  try {
    payload = (await request.json()) as PluggyWebhookPayload;
  } catch {
    logJson("pluggy_webhook_invalid_json");
    return Response.json({ error: "Invalid JSON payload" }, { status: 400 });
  }

  const normalized = normalizeWebhookEvent(payload, getBanks(env));
  logJson("pluggy_webhook_received", {
    event: normalized.event,
    eventId: normalized.eventId,
    itemId: normalized.itemId,
    bankId: normalized.bankId,
    bankName: normalized.bankName,
    triggeredBy: normalized.triggeredBy,
    errorCode: normalized.errorCode,
    errorMessage: normalized.errorMessage,
  });

  if (normalized.isAlertEvent) {
    logJson("pluggy_item_alert", {
      event: normalized.event,
      bankId: normalized.bankId,
      bankName: normalized.bankName,
      itemId: normalized.itemId,
      errorCode: normalized.errorCode,
      errorMessage: normalized.errorMessage,
    });
  }

  if (normalized.shouldInvalidateCache) {
    await invalidateCaches(env, normalized.itemId);
  }

  if (normalized.shouldRefreshCache) {
    ctx.waitUntil(
      warmCaches(env).catch((err) => {
        logJson("pluggy_webhook_warm_error", {
          event: normalized.event,
          bankId: normalized.bankId,
          message: err instanceof Error ? err.message : "Erro ao aquecer cache",
        });
      }),
    );
  }

  return Response.json({
    ok: true,
    event: normalized.event,
    bankId: normalized.bankId,
    invalidated: normalized.shouldInvalidateCache,
    refreshing: normalized.shouldRefreshCache,
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/webhook/pluggy") {
      return handlePluggyWebhook(request, env, ctx, url);
    }

    if (request.method !== "GET") {
      return Response.json({ error: "Method not allowed" }, { status: 405 });
    }

    if (url.pathname === "/health") {
      return Response.json({ ok: true });
    }

    if (url.pathname !== "/summary" && url.pathname !== "/investments") {
      return Response.json({ error: "Not found" }, { status: 404 });
    }

    if (!isAuthorized(request, env, url)) {
      logJson("auth_rejected", { path: url.pathname });
      return Response.json({ error: "Unauthorized" }, { status: 401 });
    }

    const isInvestments = url.pathname === "/investments";
    const forceFresh = url.searchParams.get("fresh") === "1";
    const cache = caches.default;
    const cacheReq = new Request(isInvestments ? INVESTMENTS_CACHE_KEY : SUMMARY_CACHE_KEY, {
      method: "GET",
    });

    if (!forceFresh) {
      const cached = await cache.match(cacheReq);
      if (cached) {
        logJson(isInvestments ? "investments_cache_hit" : "summary_cache_hit");
        const headers = new Headers(cached.headers);
        headers.set("Cache-Control", "no-store");
        headers.set("X-Cache", "HIT");
        return new Response(cached.body, { status: 200, headers });
      }
    }

    const started = Date.now();
    try {
      const payload = isInvestments
        ? await buildLiveInvestments(env)
        : await buildLiveSummary(env);
      const cacheResponse = Response.json(payload, {
        status: 200,
        headers: {
          "Cache-Control": `public, max-age=${CACHE_TTL_SECONDS}`,
        },
      });
      ctx.waitUntil(cache.put(cacheReq, cacheResponse));

      logJson(isInvestments ? "investments_fetched" : "summary_fetched", {
        durationMs: Date.now() - started,
        fresh: forceFresh,
      });
      return Response.json(payload, {
        status: 200,
        headers: {
          "Cache-Control": "no-store",
          "X-Cache": "MISS",
        },
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Internal error";
      logJson(isInvestments ? "investments_error" : "summary_error", {
        durationMs: Date.now() - started,
        message,
      });
      return Response.json({ error: message }, { status: 502 });
    }
  },
  async scheduled(
    controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    logJson("scheduled_refresh_started", { cron: controller.cron });
    ctx.waitUntil(
      warmCaches(env).catch((err) => {
        logJson("scheduled_refresh_error", {
          cron: controller.cron,
          message: err instanceof Error ? err.message : "Erro ao atualizar cache agendado",
        });
      }),
    );
  },
} satisfies ExportedHandler<Env>;
