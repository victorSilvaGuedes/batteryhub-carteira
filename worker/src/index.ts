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

export interface Env {
  PLUGGY_CLIENT_ID: string;
  PLUGGY_CLIENT_SECRET: string;
  WIDGET_TOKEN: string;
  ITEM_NUBANK: string;
  ITEM_PICPAY: string;
  ITEM_MERCADO_PAGO: string;
  ITEM_BRADESCARD: string;
  TIMEZONE?: string;
}

const PLUGGY_BASE_URL = "https://api.pluggy.ai";
const CACHE_TTL_SECONDS = 900; // 15 min
const SUMMARY_CACHE_KEY = "https://faturas-widget.internal/cache/summary-v9";
const INVESTMENTS_CACHE_KEY = "https://faturas-widget.internal/cache/investments-v4";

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

async function getPluggyApiKey(env: Env): Promise<string> {
  const res = await fetch(`${PLUGGY_BASE_URL}/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      clientId: env.PLUGGY_CLIENT_ID,
      clientSecret: env.PLUGGY_CLIENT_SECRET,
    }),
  });

  if (!res.ok) {
    throw new Error(`Pluggy auth failed (${res.status})`);
  }

  const data = (await res.json()) as { apiKey?: string };
  if (!data.apiKey) {
    throw new Error("Pluggy auth response missing apiKey");
  }
  return data.apiKey;
}

async function pluggyGet<T>(path: string, apiKey: string): Promise<T> {
  const res = await fetch(`${PLUGGY_BASE_URL}${path}`, {
    headers: {
      "Content-Type": "application/json",
      "X-API-KEY": apiKey,
    },
  });
  if (!res.ok) {
    throw new Error(`Pluggy GET ${path} failed (${res.status})`);
  }
  return (await res.json()) as T;
}

async function fetchBankData(bank: BankConfig, apiKey: string): Promise<BankFetchResult> {
  if (!bank.itemId) {
    return { bank, accounts: [], billsByAccountId: {}, error: "itemId vazio" };
  }

  try {
    const [accRes, itemRes] = await Promise.all([
      pluggyGet<{ results?: PluggyAccount[] }>(
        `/accounts?itemId=${encodeURIComponent(bank.itemId)}`,
        apiKey,
      ),
      pluggyGet<{ status?: string; lastUpdatedAt?: string; updatedAt?: string; nextAutoSyncAt?: string }>(
        `/items/${encodeURIComponent(bank.itemId)}`,
        apiKey,
      ).catch(() => null),
    ]);
    const syncStatus = itemRes?.status ?? null;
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
            apiKey,
          ),
          pluggyGet<{ results?: PluggyTransaction[] }>(
            `/v2/transactions?accountId=${encodeURIComponent(acc.id)}`,
            apiKey,
          ),
        ]);
        billsByAccountId[acc.id] =
          billRes.status === "fulfilled" ? (billRes.value.results ?? []) : [];
        if (txRes.status === "fulfilled") {
          transactionsByAccountId[acc.id] = txRes.value.results ?? [];
        }
      }),
    );

    return { bank, accounts, billsByAccountId, transactionsByAccountId, syncStatus, lastUpdatedAt, nextAutoSyncAt };
  } catch (err) {
    return {
      bank,
      accounts: [],
      billsByAccountId: {},
      error: err instanceof Error ? err.message : "Erro ao consultar banco",
    };
  }
}

async function buildLiveSummary(env: Env): Promise<SummaryResponse> {
  const apiKey = await getPluggyApiKey(env);
  const banks = getBanks(env);
  const settled = await Promise.allSettled(banks.map((b) => fetchBankData(b, apiKey)));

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

async function fetchBankInvestments(bank: BankConfig, apiKey: string): Promise<InvestmentFetchResult> {
  if (!bank.itemId) {
    return { bank, investments: [], error: "itemId vazio" };
  }

  try {
    const [res, itemRes] = await Promise.all([
      pluggyGet<{ results?: PluggyInvestment[] }>(
        `/v2/investments?itemId=${encodeURIComponent(bank.itemId)}`,
        apiKey,
      ),
      pluggyGet<{ status?: string; lastUpdatedAt?: string; updatedAt?: string; nextAutoSyncAt?: string }>(
        `/items/${encodeURIComponent(bank.itemId)}`,
        apiKey,
      ).catch(() => null),
    ]);
    return {
      bank,
      investments: res.results ?? [],
      syncStatus: itemRes?.status ?? null,
      lastUpdatedAt: itemRes?.lastUpdatedAt ?? itemRes?.updatedAt ?? null,
      nextAutoSyncAt: itemRes?.nextAutoSyncAt ?? null,
    };
  } catch (err) {
    return {
      bank,
      investments: [],
      error: err instanceof Error ? err.message : "Erro ao consultar investimentos",
    };
  }
}

async function buildLiveInvestments(env: Env): Promise<InvestmentsResponse> {
  const apiKey = await getPluggyApiKey(env);
  const banks = getBanks(env);
  const settled = await Promise.allSettled(banks.map((b) => fetchBankInvestments(b, apiKey)));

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

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (request.method !== "GET") {
      return Response.json({ error: "Method not allowed" }, { status: 405 });
    }

    if (url.pathname === "/health") {
      return Response.json({ ok: true });
    }

    const allowedPaths = ["/summary", "/investments"];
    if (!allowedPaths.includes(url.pathname)) {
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
} satisfies ExportedHandler<Env>;
