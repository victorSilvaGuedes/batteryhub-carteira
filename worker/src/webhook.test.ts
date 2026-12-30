import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BankConfig } from "./summary.ts";
import { extractWebhookSecret, normalizeWebhookEvent } from "./webhook.ts";

const BANKS: BankConfig[] = [
  { id: "nubank", name: "Nubank", color: "#820AD1", itemId: "item-nu" },
  { id: "picpay", name: "PicPay", color: "#21C25E", itemId: "item-pp" },
];

describe("normalizeWebhookEvent", () => {
  it("classifies item/updated as cache refresh and matches bank", () => {
    const result = normalizeWebhookEvent(
      {
        event: "item/updated",
        eventId: "evt-1",
        itemId: "item-nu",
        triggeredBy: "SYNC",
      },
      BANKS,
    );

    assert.equal(result.event, "item/updated");
    assert.equal(result.eventId, "evt-1");
    assert.equal(result.bankId, "nubank");
    assert.equal(result.bankName, "Nubank");
    assert.equal(result.shouldInvalidateCache, true);
    assert.equal(result.shouldRefreshCache, true);
    assert.equal(result.isAlertEvent, false);
  });

  it("classifies item/error as alert without background refresh", () => {
    const result = normalizeWebhookEvent(
      {
        event: "item/error",
        itemId: "item-pp",
        error: { code: "INVALID_CREDENTIALS", message: "Senha inválida" },
      },
      BANKS,
    );

    assert.equal(result.bankId, "picpay");
    assert.equal(result.errorCode, "INVALID_CREDENTIALS");
    assert.equal(result.errorMessage, "Senha inválida");
    assert.equal(result.shouldInvalidateCache, true);
    assert.equal(result.shouldRefreshCache, false);
    assert.equal(result.isAlertEvent, true);
  });

  it("handles transactions/* events as refresh", () => {
    const result = normalizeWebhookEvent(
      { event: "transactions/created", itemId: "unknown-item" },
      BANKS,
    );

    assert.equal(result.bankId, null);
    assert.equal(result.shouldInvalidateCache, true);
    assert.equal(result.shouldRefreshCache, true);
    assert.equal(result.isAlertEvent, false);
  });
});

describe("extractWebhookSecret", () => {
  it("reads secret from X-Pluggy-Webhook-Secret header", () => {
    const req = new Request("https://example.com/webhook/pluggy", {
      method: "POST",
      headers: { "X-Pluggy-Webhook-Secret": "my-secret" },
    });
    assert.equal(extractWebhookSecret(req, new URL(req.url)), "my-secret");
  });

  it("reads secret from Authorization Bearer header", () => {
    const req = new Request("https://example.com/webhook/pluggy", {
      method: "POST",
      headers: { Authorization: "Bearer bearer-secret" },
    });
    assert.equal(extractWebhookSecret(req, new URL(req.url)), "bearer-secret");
  });

  it("reads secret from query param fallback", () => {
    const req = new Request("https://example.com/webhook/pluggy?secret=qs-secret", {
      method: "POST",
    });
    assert.equal(extractWebhookSecret(req, new URL(req.url)), "qs-secret");
  });
});
