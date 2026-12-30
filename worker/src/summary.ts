export interface BankConfig {
  id: string;
  name: string;
  color: string;
  itemId: string;
}

export interface PluggyAccount {
  id: string;
  type: string;
  subtype?: string;
  name?: string;
  balance?: number;
  creditData?: {
    creditLimit?: number;
    availableCreditLimit?: number;
    balanceDueDate?: string;
    balanceCloseDate?: string;
    minimumPayment?: number;
  };
}

export interface PluggyBill {
  id?: string;
  dueDate?: string;
  totalAmount?: number;
  minimumPaymentAmount?: number;
}

export interface PluggyTransaction {
  amount?: number;
  status?: string;
  date?: string;
  category?: string;
  description?: string;
  creditCardMetadata?: {
    billForecastDate?: string;
    billId?: string;
  };
}

export type DueStatus = "late" | "soon" | "warn" | "ok" | "error";

export interface CardSummary {
  id: string;
  name: string;
  color: string;
  billAmount: number;
  openBalance: number;
  billType: "fechada" | "aberta" | "sem_cartao" | "erro";
  dueDate: string | null;
  closeDate: string | null;
  daysUntilDue: number | null;
  bankBalance: number | null;
  minimumPayment: number | null;
  creditLimit: number | null;
  availableLimit: number | null;
  usedPct: number | null;
  status: DueStatus;
  error: string | null;
  syncStatus?: string | null;
  executionStatus?: string | null;
  syncError?: string | null;
  lastUpdatedAt?: string | null;
  nextAutoSyncAt?: string | null;
}

export interface SummaryTotals {
  billsTotal: number;
  bankBalance: number;
  projectedNet: number;
  creditLimitTotal: number;
  creditUsedPct: number | null;
}

export interface SummaryResponse {
  updatedAt: string;
  lastSyncAt: string | null;
  totals: SummaryTotals;
  cards: CardSummary[];
}

export interface BankFetchResult {
  bank: BankConfig;
  accounts: PluggyAccount[];
  billsByAccountId: Record<string, PluggyBill[]>;
  transactionsByAccountId?: Record<string, PluggyTransaction[]>;
  syncStatus?: string | null;
  executionStatus?: string | null;
  syncError?: string | null;
  lastUpdatedAt?: string | null;
  nextAutoSyncAt?: string | null;
  error?: string;
}

export function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/**
 * Returns today's YYYY-MM-DD in the given IANA timezone (e.g. America/Sao_Paulo).
 */
export function getTodayDateOnly(now: Date, timeZone = "America/Sao_Paulo"): string {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return formatter.format(now);
}

/**
 * Computes whole-day difference (due - today) from YYYY-MM-DD strings without timezone drift.
 */
export function diffDays(dueIso: string | null | undefined, todayIso: string): number | null {
  if (!dueIso) return null;
  const duePart = String(dueIso).slice(0, 10);
  const [dy, dm, dd] = duePart.split("-").map(Number);
  const [ty, tm, td] = todayIso.split("-").map(Number);
  if (!dy || !dm || !dd || !ty || !tm || !td) return null;
  const dueUtc = Date.UTC(dy, dm - 1, dd);
  const todayUtc = Date.UTC(ty, tm - 1, td);
  return Math.round((dueUtc - todayUtc) / 86_400_000);
}

/**
 * Advances a past YYYY-MM-DD due date month by month until it is >= todayIso,
 * clamping the day to the target month's length (e.g. 31 -> 28/30).
 */
export function advanceToNextDueDate(pastIso: string, todayIso: string): string {
  const [py, pm, pd] = pastIso.slice(0, 10).split("-").map(Number);
  if (!py || !pm || !pd) return pastIso.slice(0, 10);

  let year = py;
  let month = pm; // 1-12
  for (let i = 0; i < 24; i++) {
    const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
    const day = Math.min(pd, daysInMonth);
    const candidate = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    const diff = diffDays(candidate, todayIso);
    if (diff !== null && diff >= 0) return candidate;
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return pastIso.slice(0, 10);
}

export function classifyDueStatus(daysUntilDue: number | null, billAmount: number): DueStatus {
  if (billAmount <= 0 || daysUntilDue === null) return "ok";
  if (daysUntilDue <= 2) return "late";
  if (daysUntilDue <= 7) return "warn";
  return "ok";
}

function isBillPayment(tx: PluggyTransaction): boolean {
  const amt = Number(tx.amount ?? 0);
  if (amt >= 0) return false;
  const text = `${tx.description ?? ""} ${tx.category ?? ""}`.toLowerCase();
  return (
    text.includes("pagamento") ||
    text.includes("payment") ||
    text.includes("fatura") ||
    text.includes("credito em conta")
  );
}

/**
 * Sums transactions assigned to a target billing cycle (YYYY-MM) via creditCardMetadata.billForecastDate,
 * ignoring previous-bill payments so advance/prior payments don't make the cycle negative.
 */
export function computeForecastBillAmount(
  transactions: PluggyTransaction[],
  targetYearMonth: string,
): number {
  let sum = 0;
  for (const tx of transactions) {
    if (tx.creditCardMetadata?.billForecastDate !== targetYearMonth) continue;
    if (isBillPayment(tx)) continue;
    const amt = Number(tx.amount ?? 0);
    if (Number.isFinite(amt)) {
      sum += amt;
    }
  }
  return Math.max(0, round2(sum));
}

export function aggregateSummary(
  results: BankFetchResult[],
  now: Date,
  timeZone = "America/Sao_Paulo",
): SummaryResponse {
  const todayIso = getTodayDateOnly(now, timeZone);
  const cards: CardSummary[] = [];
  let bankBalance = 0;

  for (const res of results) {
    const { bank, accounts, billsByAccountId, transactionsByAccountId, error } = res;

    if (error) {
      cards.push({
        id: bank.id,
        name: bank.name,
        color: bank.color,
        billAmount: 0,
        openBalance: 0,
        billType: "erro",
        dueDate: null,
        closeDate: null,
        daysUntilDue: null,
        bankBalance: null,
        minimumPayment: null,
        creditLimit: null,
        availableLimit: null,
        usedPct: null,
        status: "error",
        error,
        syncStatus: res.syncStatus ?? null,
        executionStatus: res.executionStatus ?? null,
        syncError: res.syncError ?? null,
        lastUpdatedAt: res.lastUpdatedAt ?? null,
        nextAutoSyncAt: res.nextAutoSyncAt ?? null,
      });
      continue;
    }

    let localBankBalance = 0;
    let hasBankAccount = false;
    for (const acc of accounts) {
      if (acc.type === "BANK" && typeof acc.balance === "number" && Number.isFinite(acc.balance)) {
        localBankBalance += acc.balance;
        bankBalance += acc.balance;
        hasBankAccount = true;
      }
    }

    const creditAccounts = accounts.filter((acc) => acc.type === "CREDIT");
    if (creditAccounts.length === 0) {
      cards.push({
        id: bank.id,
        name: bank.name,
        color: bank.color,
        billAmount: 0,
        openBalance: 0,
        billType: "sem_cartao",
        dueDate: null,
        closeDate: null,
        daysUntilDue: null,
        bankBalance: hasBankAccount ? round2(localBankBalance) : null,
        minimumPayment: null,
        creditLimit: null,
        availableLimit: null,
        usedPct: null,
        status: "ok",
        error: null,
        syncStatus: res.syncStatus ?? null,
        executionStatus: res.executionStatus ?? null,
        syncError: res.syncError ?? null,
        lastUpdatedAt: res.lastUpdatedAt ?? null,
        nextAutoSyncAt: res.nextAutoSyncAt ?? null,
      });
      continue;
    }

    for (let i = 0; i < creditAccounts.length; i++) {
      const acc = creditAccounts[i];
      const openBalance = Number(acc.balance ?? 0);
      const bills = [...(billsByAccountId[acc.id] ?? [])].sort((a, b) =>
        (b.dueDate ?? "").localeCompare(a.dueDate ?? ""),
      );
      const latestBill = bills[0];

      const creditDueIso = acc.creditData?.balanceDueDate
        ? String(acc.creditData.balanceDueDate).slice(0, 10)
        : null;
      const closeDateIso = acc.creditData?.balanceCloseDate
        ? String(acc.creditData.balanceCloseDate).slice(0, 10)
        : null;
      const latestBillDueIso = latestBill?.dueDate
        ? String(latestBill.dueDate).slice(0, 10)
        : null;
      const latestBillDays = diffDays(latestBillDueIso, todayIso);
      const creditDueDays = diffDays(creditDueIso, todayIso);

      let billAmount = openBalance;
      let billType: "fechada" | "aberta" = "aberta";
      let dueDate: string | null = creditDueIso;
      let minimumPayment: number | null =
        typeof acc.creditData?.minimumPayment === "number" ? acc.creditData.minimumPayment : null;

      if (
        latestBill &&
        typeof latestBill.totalAmount === "number" &&
        latestBillDays !== null &&
        latestBillDays >= 0
      ) {
        // Fatura fechada ainda vai vencer (ou vence hoje): mostra ela em destaque
        billAmount = latestBill.totalAmount;
        billType = "fechada";
        dueDate = latestBillDueIso;
        if (typeof latestBill.minimumPaymentAmount === "number") {
          minimumPayment = latestBill.minimumPaymentAmount;
        }
      } else {
        // Última fatura fechada já passou: projeta o próximo vencimento e soma via billForecastDate
        billType = "aberta";
        if (creditDueIso && creditDueDays !== null && creditDueDays >= 0) {
          dueDate = creditDueIso;
        } else if (latestBillDueIso) {
          dueDate = advanceToNextDueDate(latestBillDueIso, todayIso);
        } else if (creditDueIso) {
          dueDate = advanceToNextDueDate(creditDueIso, todayIso);
        } else {
          dueDate = null;
        }

        const txs = transactionsByAccountId?.[acc.id];
        if (dueDate && txs) {
          billAmount = computeForecastBillAmount(txs, dueDate.slice(0, 7));
        } else {
          billAmount = openBalance;
        }
      }

      const creditLimit =
        typeof acc.creditData?.creditLimit === "number" ? acc.creditData.creditLimit : null;
      const availableLimit =
        typeof acc.creditData?.availableCreditLimit === "number"
          ? acc.creditData.availableCreditLimit
          : creditLimit !== null
            ? Math.max(0, round2(creditLimit - Math.max(billAmount, openBalance)))
            : null;

      let usedPct: number | null = null;
      if (creditLimit !== null && creditLimit > 0) {
        const usedAmount = availableLimit !== null ? creditLimit - availableLimit : Math.max(billAmount, openBalance);
        usedPct = Math.min(100, Math.max(0, round2((usedAmount / creditLimit) * 100)));
      }

      const daysUntilDue = diffDays(dueDate, todayIso);
      const cardName = creditAccounts.length > 1 && acc.name ? `${bank.name} (${acc.name})` : bank.name;

      cards.push({
        id: creditAccounts.length > 1 ? `${bank.id}-${i + 1}` : bank.id,
        name: cardName,
        color: bank.color,
        billAmount: round2(billAmount),
        openBalance: round2(openBalance),
        billType,
        dueDate,
        closeDate: closeDateIso,
        daysUntilDue,
        bankBalance: hasBankAccount ? round2(localBankBalance) : null,
        minimumPayment: minimumPayment !== null ? round2(minimumPayment) : null,
        creditLimit: creditLimit !== null ? round2(creditLimit) : null,
        availableLimit: availableLimit !== null ? round2(availableLimit) : null,
        usedPct,
        status: classifyDueStatus(daysUntilDue, billAmount),
        error: null,
        syncStatus: res.syncStatus ?? null,
        executionStatus: res.executionStatus ?? null,
        syncError: res.syncError ?? null,
        lastUpdatedAt: res.lastUpdatedAt ?? null,
        nextAutoSyncAt: res.nextAutoSyncAt ?? null,
      });
    }
  }

  cards.sort((a, b) => {
    if (b.billAmount !== a.billAmount) return b.billAmount - a.billAmount;
    if (a.daysUntilDue === null && b.daysUntilDue === null) return 0;
    if (a.daysUntilDue === null) return 1;
    if (b.daysUntilDue === null) return -1;
    return a.daysUntilDue - b.daysUntilDue;
  });

  const billsTotal = round2(cards.reduce((sum, c) => sum + c.billAmount, 0));
  const roundedBankBalance = round2(bankBalance);
  const creditLimitTotal = round2(
    cards.reduce((sum, c) => sum + (c.creditLimit ?? 0), 0),
  );
  const creditUsedTotal = cards.reduce((sum, c) => {
    if (c.creditLimit === null) return sum;
    if (c.availableLimit !== null) return sum + Math.max(0, c.creditLimit - c.availableLimit);
    return sum + Math.max(c.billAmount, c.openBalance);
  }, 0);

  const lastSyncAt = cards
    .map((c) => c.lastUpdatedAt)
    .filter((ts): ts is string => Boolean(ts))
    .sort()
    .at(-1) ?? null;

  return {
    updatedAt: now.toISOString(),
    lastSyncAt,
    totals: {
      billsTotal,
      bankBalance: roundedBankBalance,
      projectedNet: round2(roundedBankBalance - billsTotal),
      creditLimitTotal,
      creditUsedPct: creditLimitTotal > 0 ? Math.min(100, round2((creditUsedTotal / creditLimitTotal) * 100)) : null,
    },
    cards,
  };
}
