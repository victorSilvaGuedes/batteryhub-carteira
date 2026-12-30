import { round2, type BankConfig } from "./summary.ts";

export interface PluggyInvestment {
  id: string;
  name?: string;
  type?: string;
  subtype?: string;
  balance?: number;
  amount?: number;
  amountOriginal?: number;
  amountProfit?: number;
  rate?: number;
  annualRate?: number;
  fixedAnnualRate?: number;
  rateType?: string;
  dueDate?: string;
  status?: string;
}

export interface InvestmentFetchResult {
  bank: BankConfig;
  investments: PluggyInvestment[];
  syncStatus?: string | null;
  executionStatus?: string | null;
  syncError?: string | null;
  lastUpdatedAt?: string | null;
  nextAutoSyncAt?: string | null;
  error?: string;
}

export interface InvestmentItem {
  id: string;
  bankId: string;
  bankName: string;
  color: string;
  name: string;
  subtype: string | null;
  balance: number;
  originalAmount: number | null;
  profit: number | null;
  rateLabel: string | null;
  dueDate: string | null;
  sharePct: number;
  syncStatus?: string | null;
  executionStatus?: string | null;
  syncError?: string | null;
  lastUpdatedAt?: string | null;
  nextAutoSyncAt?: string | null;
}

export interface InvestmentsTotals {
  investedTotal: number;
  originalTotal: number;
  hasOriginalData: boolean;
  profitTotal: number;
  hasProfitData: boolean;
  count: number;
}

export interface InvestmentsResponse {
  updatedAt: string;
  lastSyncAt: string | null;
  totals: InvestmentsTotals;
  items: InvestmentItem[];
  errors: Array<{ bankId: string; error: string }>;
}

export function formatRateLabel(inv: PluggyInvestment): string | null {
  const rateType = inv.rateType ? String(inv.rateType).toUpperCase() : "";
  if (typeof inv.rate === "number" && inv.rate > 0 && rateType) {
    return `${round2(inv.rate).toString().replace(".", ",")}% ${rateType}`;
  }
  if (typeof inv.annualRate === "number" && inv.annualRate > 0 && rateType) {
    return `${round2(inv.annualRate).toString().replace(".", ",")}% ${rateType}`;
  }
  if (typeof inv.fixedAnnualRate === "number" && inv.fixedAnnualRate > 0) {
    return `${round2(inv.fixedAnnualRate).toString().replace(".", ",")}% a.a.`;
  }
  return null;
}

export function aggregateInvestments(
  results: InvestmentFetchResult[],
  now: Date,
): InvestmentsResponse {
  const rawItems: Omit<InvestmentItem, "sharePct">[] = [];
  const errors: Array<{ bankId: string; error: string }> = [];
  let originalTotal = 0;
  let hasOriginalData = false;
  let profitTotal = 0;
  let hasProfitData = false;

  for (const res of results) {
    if (res.error) {
      errors.push({ bankId: res.bank.id, error: res.error });
      continue;
    }

    for (const inv of res.investments) {
      if (inv.status === "TOTAL_WITHDRAWAL") continue;
      const balance = Number(inv.balance ?? inv.amount ?? 0);
      if (!Number.isFinite(balance) || balance <= 0) continue;

      let originalAmount: number | null = null;
      if (
        typeof inv.amountOriginal === "number" &&
        Number.isFinite(inv.amountOriginal) &&
        inv.amountOriginal > 0
      ) {
        originalAmount = round2(inv.amountOriginal);
        originalTotal += originalAmount;
        hasOriginalData = true;
      }

      let profit: number | null = null;
      if (typeof inv.amountProfit === "number" && Number.isFinite(inv.amountProfit)) {
        profit = round2(inv.amountProfit);
        profitTotal += profit;
        hasProfitData = true;
      } else if (originalAmount !== null) {
        profit = round2(balance - originalAmount);
        profitTotal += profit;
        hasProfitData = true;
      }

      rawItems.push({
        id: inv.id,
        bankId: res.bank.id,
        bankName: res.bank.name,
        color: res.bank.color,
        name: inv.name?.trim() || inv.subtype || "Aplicação",
        subtype: inv.subtype ?? inv.type ?? null,
        balance: round2(balance),
        originalAmount,
        profit,
        rateLabel: formatRateLabel(inv),
        dueDate: inv.dueDate ? String(inv.dueDate).slice(0, 10) : null,
        syncStatus: res.syncStatus ?? null,
        executionStatus: res.executionStatus ?? null,
        syncError: res.syncError ?? null,
        lastUpdatedAt: res.lastUpdatedAt ?? null,
        nextAutoSyncAt: res.nextAutoSyncAt ?? null,
      });
    }
  }

  rawItems.sort((a, b) => b.balance - a.balance);

  const investedTotal = round2(rawItems.reduce((sum, item) => sum + item.balance, 0));
  const items: InvestmentItem[] = rawItems.map((item) => ({
    ...item,
    sharePct: investedTotal > 0 ? round2((item.balance / investedTotal) * 100) : 0,
  }));

  const lastSyncAt = items
    .map((i) => i.lastUpdatedAt)
    .filter((ts): ts is string => Boolean(ts))
    .sort()
    .at(-1) ?? null;

  return {
    updatedAt: now.toISOString(),
    lastSyncAt,
    totals: {
      investedTotal,
      originalTotal: round2(originalTotal),
      hasOriginalData,
      profitTotal: round2(profitTotal),
      hasProfitData,
      count: items.length,
    },
    items,
    errors,
  };
}
