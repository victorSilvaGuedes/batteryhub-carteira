import assert from "node:assert/strict";
import test from "node:test";
import {
  advanceToNextDueDate,
  aggregateSummary,
  computeForecastBillAmount,
  diffDays,
  getTodayDateOnly,
  type BankFetchResult,
} from "./summary.ts";

test("diffDays handles YYYY-MM-DD and ISO timestamps without timezone drift", () => {
  assert.equal(diffDays("2026-12-28T00:00:00.000Z", "2026-12-26"), 2);
  assert.equal(diffDays("2026-12-26", "2026-12-26"), 0);
  assert.equal(diffDays("2026-12-24", "2026-12-26"), -2);
  assert.equal(diffDays(null, "2026-12-26"), null);
});

test("getTodayDateOnly respects America/Sao_Paulo timezone", () => {
  // 2026-12-27T01:30:00Z is still 2026-12-26 22:30 in Sao Paulo (UTC-3)
  const lateUtc = new Date("2026-12-27T01:30:00.000Z");
  assert.equal(getTodayDateOnly(lateUtc, "America/Sao_Paulo"), "2026-12-26");
});

test("aggregateSummary orders by earliest due date, prefers closed bill, and handles card-only bank", () => {
  const results: BankFetchResult[] = [
    {
      bank: { id: "nubank", name: "Nubank", color: "#820AD1", itemId: "nu" },
      accounts: [
        { id: "nu-bank", type: "BANK", balance: 2500 },
        {
          id: "nu-cc",
          type: "CREDIT",
          balance: 1280.5,
          creditData: {
            creditLimit: 5000,
            availableCreditLimit: 3719.5,
            balanceDueDate: "2027-01-03",
            balanceCloseDate: "2026-12-27",
          },
        },
      ],
      billsByAccountId: { "nu-cc": [] },
    },
    {
      bank: { id: "bradescard", name: "Bradescard (Amazon)", color: "#CC092F", itemId: "bra" },
      accounts: [
        {
          id: "bra-cc",
          type: "CREDIT",
          balance: 120,
          creditData: { creditLimit: 3000, availableCreditLimit: 2240, balanceDueDate: "2027-01-28" },
        },
      ],
      billsByAccountId: {
        "bra-cc": [
          { dueDate: "2026-11-28T00:00:00.000Z", totalAmount: 400, minimumPaymentAmount: 60 },
          { dueDate: "2026-12-28T00:00:00.000Z", totalAmount: 640, minimumPaymentAmount: 96 },
        ],
      },
    },
  ];

  const summary = aggregateSummary(results, new Date("2026-12-26T15:00:00.000Z"), "America/Sao_Paulo");

  assert.equal(summary.cards[0].id, "nubank");
  assert.equal(summary.cards[0].billType, "aberta");
  assert.equal(summary.cards[0].bankBalance, 2500);
  assert.equal(summary.cards[0].closeDate, "2026-12-27");
  assert.equal(summary.cards[0].daysUntilDue, 8);
  assert.equal(summary.cards[0].status, "ok");

  assert.equal(summary.cards[1].id, "bradescard");
  assert.equal(summary.cards[1].billType, "fechada");
  assert.equal(summary.cards[1].billAmount, 640);
  assert.equal(summary.cards[1].bankBalance, null);
  assert.equal(summary.cards[1].daysUntilDue, 2);
  assert.equal(summary.cards[1].status, "late");

  assert.equal(summary.totals.billsTotal, 1920.5);
  assert.equal(summary.totals.bankBalance, 2500);
  assert.equal(summary.totals.projectedNet, 579.5);
  assert.equal(summary.totals.creditLimitTotal, 8000);
});

test("aggregateSummary prefers openBalance and projects next due date when latest closed bill is past", () => {
  const results: BankFetchResult[] = [
    {
      bank: { id: "picpay", name: "PicPay", color: "#21C25E", itemId: "pic" },
      accounts: [
        {
          id: "pic-cc",
          type: "CREDIT",
          balance: 492,
          creditData: { creditLimit: 590, availableCreditLimit: 98, balanceDueDate: "2026-12-05" },
        },
      ],
      billsByAccountId: {
        "pic-cc": [{ dueDate: "2026-12-05T00:00:00.000Z", totalAmount: 3.32 }],
      },
    },
    {
      bank: { id: "mercadopago", name: "Mercado Pago", color: "#009EE3", itemId: "mp" },
      accounts: [
        {
          id: "mp-cc",
          type: "CREDIT",
          balance: 274.77,
          creditData: { creditLimit: 7500, availableCreditLimit: 7225.23, balanceDueDate: "2026-12-07" },
        },
      ],
      billsByAccountId: {
        "mp-cc": [{ dueDate: "2026-12-07T00:00:00.000Z", totalAmount: 0 }],
      },
    },
  ];

  const summary = aggregateSummary(results, new Date("2026-12-26T16:36:00.000Z"), "America/Sao_Paulo");

  assert.equal(summary.cards[0].id, "picpay");
  assert.equal(summary.cards[0].billType, "aberta");
  assert.equal(summary.cards[0].billAmount, 492);
  assert.equal(summary.cards[0].dueDate, "2027-01-05");
  assert.equal(summary.cards[0].daysUntilDue, 10);
  assert.equal(summary.cards[0].status, "ok");

  assert.equal(summary.cards[1].id, "mercadopago");
  assert.equal(summary.cards[1].billType, "aberta");
  assert.equal(summary.cards[1].billAmount, 274.77);
  assert.equal(summary.cards[1].dueDate, "2027-01-07");
  assert.equal(summary.cards[1].daysUntilDue, 12);

  assert.equal(summary.totals.billsTotal, 766.77);
  assert.equal(advanceToNextDueDate("2026-01-31", "2026-02-05"), "2026-02-28");
});

test("computeForecastBillAmount sums target cycle and ignores previous bill payment", () => {
  const txs = [
    { amount: 200.5, description: "Mercado", creditCardMetadata: { billForecastDate: "2027-01" } },
    { amount: 147.45, description: "Assinatura", creditCardMetadata: { billForecastDate: "2027-01" } },
    { amount: -411.33, description: "Pagamento recebido", creditCardMetadata: { billForecastDate: "2027-01" } },
    { amount: 343.86, description: "Parcela 2/5", creditCardMetadata: { billForecastDate: "2027-02" } },
  ];
  assert.equal(computeForecastBillAmount(txs, "2027-01"), 347.95);
  assert.equal(computeForecastBillAmount(txs, "2027-02"), 343.86);
  assert.equal(computeForecastBillAmount(txs, "2027-03"), 0);
});
