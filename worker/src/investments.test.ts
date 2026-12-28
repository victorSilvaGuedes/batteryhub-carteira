import assert from "node:assert/strict";
import test from "node:test";
import { aggregateInvestments, formatRateLabel, type InvestmentFetchResult } from "./investments.ts";

test("formatRateLabel formats CDI and fixed annual rates cleanly", () => {
  assert.equal(formatRateLabel({ id: "1", rate: 102, rateType: "CDI" }), "102% CDI");
  assert.equal(formatRateLabel({ id: "2", annualRate: 100, rateType: "CDI" }), "100% CDI");
  assert.equal(formatRateLabel({ id: "3", fixedAnnualRate: 12.5 }), "12,5% a.a.");
  assert.equal(formatRateLabel({ id: "4" }), null);
});

test("aggregateInvestments filters redeemed/zero items, sorts descending, and computes sharePct", () => {
  const results: InvestmentFetchResult[] = [
    {
      bank: { id: "nubank", name: "Nubank", color: "#820AD1", itemId: "nu" },
      investments: [
        {
          id: "inv-nu-1",
          name: "Caixinha Reserva",
          subtype: "CDB",
          balance: 3000,
          amountProfit: 150.5,
          rate: 100,
          rateType: "CDI",
          dueDate: "2028-05-12T00:00:00.000Z",
          status: "ACTIVE",
        },
        {
          id: "inv-nu-closed",
          name: "Resgatado",
          balance: 500,
          status: "TOTAL_WITHDRAWAL",
        },
      ],
    },
    {
      bank: { id: "picpay", name: "PicPay", color: "#21C25E", itemId: "pic" },
      investments: [
        {
          id: "inv-pic-1",
          name: "Cofrinho Viagem",
          subtype: "CDB",
          balance: 1000,
          amountProfit: 49.5,
          rate: 102,
          rateType: "CDI",
          status: "ACTIVE",
        },
        {
          id: "inv-pic-zero",
          name: "Zero",
          balance: 0,
          status: "ACTIVE",
        },
      ],
    },
    {
      bank: { id: "bradescard", name: "Bradescard (Amazon)", color: "#CC092F", itemId: "bra" },
      investments: [],
      error: "403",
    },
  ];

  const out = aggregateInvestments(results, new Date("2026-12-26T20:00:00.000Z"));

  assert.equal(out.totals.investedTotal, 4000);
  assert.equal(out.totals.profitTotal, 200);
  assert.equal(out.totals.hasProfitData, true);
  assert.equal(out.totals.count, 2);

  assert.equal(out.items[0].id, "inv-nu-1");
  assert.equal(out.items[0].sharePct, 75);
  assert.equal(out.items[0].dueDate, "2028-05-12");

  assert.equal(out.items[1].id, "inv-pic-1");
  assert.equal(out.items[1].sharePct, 25);
  assert.equal(out.items[1].rateLabel, "102% CDI");

  assert.equal(out.errors.length, 1);
  assert.equal(out.errors[0].bankId, "bradescard");
});

test("aggregateInvestments computes profit from balance - amountOriginal when amountProfit is null", () => {
  const results: InvestmentFetchResult[] = [
    {
      bank: { id: "mercadopago", name: "Mercado Pago", color: "#009EE3", itemId: "mp" },
      investments: [
        {
          id: "inv-mp-1",
          name: "CDB - MERCADO CREDITO",
          subtype: "CDB",
          balance: 3023.34,
          amountOriginal: 3000,
          amountProfit: undefined,
          rate: 130,
          rateType: "CDI",
          dueDate: "2027-03-01T03:00:00.000Z",
          status: "ACTIVE",
        },
      ],
    },
    {
      bank: { id: "picpay", name: "PicPay", color: "#21C25E", itemId: "pic" },
      investments: [
        {
          id: "inv-pic-1",
          name: "CDB - PICPAY BANK",
          subtype: "CDB",
          balance: 33.51,
          amountOriginal: 33.08,
          rate: 102,
          rateType: "CDI",
          dueDate: "2029-11-08T03:00:00.000Z",
          status: "ACTIVE",
        },
      ],
    },
  ];

  const out = aggregateInvestments(results, new Date("2026-12-26T22:00:00.000Z"));
  assert.equal(out.totals.investedTotal, 3056.85);
  assert.equal(out.totals.originalTotal, 3033.08);
  assert.equal(out.totals.hasOriginalData, true);
  assert.equal(out.totals.profitTotal, 23.77);
  assert.equal(out.totals.hasProfitData, true);
  assert.equal(out.items[0].originalAmount, 3000);
  assert.equal(out.items[0].profit, 23.34);
  assert.equal(out.items[1].originalAmount, 33.08);
  assert.equal(out.items[1].profit, 0.43);
});
