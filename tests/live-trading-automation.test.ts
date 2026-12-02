import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConditionalOrderService,
  ConditionalOrderStore,
  WeeklyAllowanceStore,
  utcWeekStart,
  type ConditionalTradingPort,
  type NewConditionalOrder,
} from "../src/live-trading/automation.js";
import { USDC_MINT, WSOL_MINT } from "../src/kernel/money.js";
import { pubkey } from "./signer-fixtures.js";
import { removeDir } from "./helpers.js";

const USER = "shakib";
const OTHER = "someone-else";
const ACCOUNT = pubkey(8);
const nowStart = Date.UTC(2026, 10, 22, 12, 0, 0);
const stores: Array<{ close(): void }> = [];
const dirs: string[] = [];

afterEach(() => {
  for (const store of stores.splice(0).reverse()) store.close();
  for (const dir of dirs.splice(0)) removeDir(dir);
});

function orderStore() {
  const store = new ConditionalOrderStore();
  stores.push(store);
  return store;
}

function allowanceStore(now: () => number) {
  const store = new WeeklyAllowanceStore(":memory:", { now });
  stores.push(store);
  return store;
}

function orderInput(expiresAt = nowStart + 60_000): NewConditionalOrder {
  return {
    inputMint: WSOL_MINT,
    outputMint: USDC_MINT,
    triggerMint: WSOL_MINT,
    direction: "above",
    triggerPriceMicros: "200000000",
    amount: { mode: "fraction", fractionBps: 7_500 },
    maxAmountIn: "3000000000",
    maxSlippageBps: 75,
    expiresAt,
  };
}

function tradingPort(now: () => number, balance = 10_000_000_000n) {
  const port: ConditionalTradingPort = {
    balance: vi.fn(async () => balance),
    quote: vi.fn(async () => ({
      id: "fresh-quote",
      expiresAt: now() + 10_000,
    })),
    execute: vi.fn(async () => ({
      id: "approval-1",
      state: "awaiting-approval",
    })),
  };
  return port;
}

function serviceFixture(
  options: {
    now?: number;
    priceObservedAt?: number;
    priceMicros?: string;
    balance?: bigint;
    approvalRequired?: boolean;
  } = {},
) {
  let now = options.now ?? nowStart;
  const getNow = () => now;
  const store = orderStore();
  const trading = tradingPort(getNow, options.balance);
  const service = new ConditionalOrderService({
    store,
    trading,
    price: async () => ({
      priceMicros: options.priceMicros ?? "201000000",
      observedAt: options.priceObservedAt ?? getNow(),
      source: "test-price-feed",
    }),
    now: getNow,
    approvalRequired: () => options.approvalRequired ?? true,
  });
  return {
    service,
    store,
    trading,
    setNow: (value: number) => (now = value),
    getNow,
  };
}

function grant(
  store: WeeklyAllowanceStore,
  now: number,
  overrides: Partial<{
    weeklyCapUsdMicros: string;
    maxTradeUsdMicros: string;
    expiresAt: number;
  }> = {},
) {
  return store.create({
    owner: USER,
    account: ACCOUNT,
    weeklyCapUsdMicros: overrides.weeklyCapUsdMicros ?? "100000000",
    maxTradeUsdMicros: overrides.maxTradeUsdMicros ?? "50000000",
    expiresAt: overrides.expiresAt ?? now + 30 * 24 * 60 * 60 * 1000,
    approvedBy: USER,
  });
}

function evidence(now: number, usdMicros = "20000000", suffix = "a") {
  return {
    usdMicros,
    observedAt: now,
    source: "fresh-swap-quote",
    quoteHash: suffix.repeat(64),
  };
}

function reservationInput(
  allowanceId: string,
  now: number,
  overrides: Partial<{
    owner: string;
    account: string;
    inputMint: string;
    outputMint: string;
    idempotencyKey: string;
    valuation: ReturnType<typeof evidence>;
  }> = {},
) {
  return {
    allowanceId,
    owner: overrides.owner ?? USER,
    account: overrides.account ?? ACCOUNT,
    inputMint: overrides.inputMint ?? WSOL_MINT,
    outputMint: overrides.outputMint ?? USDC_MINT,
    idempotencyKey: overrides.idempotencyKey ?? `reservation-${Math.random()}`,
    valuation: overrides.valuation ?? evidence(now),
  };
}

describe("conditional SOL/USDC orders", () => {
  it("requires confirmation, triggers on a fresh price, caps percentage size, and only creates an approval", async () => {
    const { service, trading } = serviceFixture({ balance: 10_000_000_000n });
    const created = service.create(USER, "order-1", orderInput());
    expect(created.status).toBe("awaiting-confirmation");

    service.confirm(USER, created.id);
    const result = await service.tick();

    expect(result.triggered).toBe(1);
    expect(trading.quote).toHaveBeenCalledWith({
      side: "sell",
      inputMint: WSOL_MINT,
      outputMint: USDC_MINT,
      amountIn: 3_000_000_000n,
      slippageBps: 75,
    });
    expect(trading.execute).toHaveBeenCalledWith("fresh-quote", {
      idempotencyKey: `conditional-order-${created.id}`,
      actor: USER,
      dryRun: false,
    });
    expect(service.get(USER, created.id)?.status).toBe("awaiting-approval");
    expect(service.get(OTHER, created.id)).toBeUndefined();
    // The adapter contract exposes quote/execute only; no signer or broadcast is invoked here.
    expect(result.awaitingApproval).toBe(1);
  });

  it("does not trigger on a stale price observation", async () => {
    const { service, trading } = serviceFixture({
      priceObservedAt: nowStart - 30_001,
    });
    const order = service.create(USER, "stale-price", orderInput());
    service.confirm(USER, order.id);

    await service.tick();

    expect(service.get(USER, order.id)?.status).toBe("armed");
    expect(trading.quote).not.toHaveBeenCalled();
    expect(trading.execute).not.toHaveBeenCalled();
  });

  it("expires an armed order when its deadline is reached", async () => {
    const { service, setNow, trading } = serviceFixture();
    const order = service.create(USER, "expires", orderInput(nowStart + 1));
    service.confirm(USER, order.id);
    setNow(nowStart + 1);

    await service.tick();

    expect(service.get(USER, order.id)?.status).toBe("expired");
    expect(trading.quote).not.toHaveBeenCalled();
  });

  it("expires a claimed order that was waiting to create its approval", async () => {
    const { service, store, setNow, trading } = serviceFixture();
    const order = service.create(
      USER,
      "claimed-expiry",
      orderInput(nowStart + 1),
    );
    service.confirm(USER, order.id);
    store.transition(
      order.id,
      "armed",
      { status: "creating-execution", quoteId: "old-quote", amountIn: "1" },
      nowStart,
    );
    setNow(nowStart + 1);

    await service.tick();

    expect(service.get(USER, order.id)?.status).toBe("expired");
    expect(trading.execute).not.toHaveBeenCalled();
  });

  it("takes a fresh quote when the pinned quote expires before its execution exists", async () => {
    let now = nowStart;
    const getNow = () => now;
    const store = orderStore();
    let quotes = 0;
    const trading: ConditionalTradingPort = {
      balance: vi.fn(async () => 10_000_000_000n),
      quote: vi.fn(async () => {
        quotes++;
        return { id: `quote-${quotes}`, expiresAt: getNow() + 1_000 };
      }),
      execute: vi.fn(async (quoteId: string) => {
        if (quoteId === "quote-1") throw new Error("execution_unavailable");
        return { id: "approval-2", state: "awaiting-approval" };
      }),
    };
    const service = new ConditionalOrderService({
      store,
      trading,
      price: async () => ({
        priceMicros: "201000000",
        observedAt: getNow(),
        source: "test-price-feed",
      }),
      now: getNow,
      approvalRequired: () => true,
    });
    const order = service.create(USER, "requote", orderInput());
    service.confirm(USER, order.id);

    await service.tick();
    expect(service.get(USER, order.id)?.status).toBe("creating-execution");

    now = nowStart + 1_001;
    const result = await service.tick();

    expect(trading.quote).toHaveBeenCalledTimes(2);
    expect(trading.execute).toHaveBeenLastCalledWith("quote-2", {
      idempotencyKey: `conditional-order-${order.id}`,
      actor: USER,
      dryRun: false,
    });
    expect(result.awaitingApproval).toBe(1);
    expect(service.get(USER, order.id)?.status).toBe("awaiting-approval");
  });

  it("enforces owner-only confirmation and cancellation, with idempotent creation", () => {
    const { service } = serviceFixture();
    const original = service.create(USER, "owner-key", orderInput());
    expect(service.create(USER, "owner-key", orderInput())).toEqual(original);
    expect(() => service.create(OTHER, "owner-key", orderInput())).toThrow(
      "idempotency_key_conflict",
    );
    expect(() => service.confirm(OTHER, original.id)).toThrow(
      "order_not_found",
    );
    expect(() => service.cancel(OTHER, original.id)).toThrow("order_not_found");
    expect(service.cancel(USER, original.id).status).toBe("cancelled");
  });

  it("refuses to arm an order when the exact-approval policy is disabled", () => {
    const { service } = serviceFixture({ approvalRequired: false });
    expect(() => service.create(USER, "no-approval", orderInput())).toThrow(
      "approval_required_for_conditional_orders",
    );
  });
});

describe("revocable weekly swap allowances", () => {
  it("allows only the SOL/USDC pair in either direction and totals both against one cap", () => {
    const store = allowanceStore(() => nowStart);
    const allowance = grant(store, nowStart);
    store.reserve(
      reservationInput(allowance.id, nowStart, {
        idempotencyKey: "sol-to-usdc",
      }),
    );
    store.reserve(
      reservationInput(allowance.id, nowStart, {
        idempotencyKey: "usdc-to-sol",
        inputMint: USDC_MINT,
        outputMint: WSOL_MINT,
      }),
    );
    expect(store.usage(allowance.id, nowStart).usedUsdMicros).toBe("40000000");
    expect(() =>
      store.reserve(
        reservationInput(allowance.id, nowStart, {
          inputMint: WSOL_MINT,
          outputMint: pubkey(3),
          idempotencyKey: "other-asset",
        }),
      ),
    ).toThrow("allowance_pair_denied");
  });

  it("requires a fresh valuation, matching owner/account, and respects the per-trade cap", () => {
    const store = allowanceStore(() => nowStart);
    const allowance = grant(store, nowStart, { maxTradeUsdMicros: "30000000" });
    expect(() =>
      store.reserve(
        reservationInput(allowance.id, nowStart, {
          idempotencyKey: "stale",
          valuation: {
            ...evidence(nowStart - 30_001),
            observedAt: nowStart - 30_001,
          },
        }),
      ),
    ).toThrow("fresh_quote_valuation_required");
    expect(() =>
      store.reserve(
        reservationInput(allowance.id, nowStart, {
          owner: OTHER,
          idempotencyKey: "wrong-owner",
        }),
      ),
    ).toThrow("allowance_scope_mismatch");
    expect(() =>
      store.reserve(
        reservationInput(allowance.id, nowStart, {
          account: pubkey(9),
          idempotencyKey: "wrong-account",
        }),
      ),
    ).toThrow("allowance_scope_mismatch");
    expect(() =>
      store.reserve(
        reservationInput(allowance.id, nowStart, {
          idempotencyKey: "trade-cap",
          valuation: evidence(nowStart, "30000001"),
        }),
      ),
    ).toThrow("allowance_trade_cap_exceeded");
  });

  it("enforces the aggregate cap atomically across two SQLite connections", async () => {
    const dir = mkdtempSync(join(tmpdir(), "weekly-allowance-"));
    dirs.push(dir);
    const path = join(dir, "allowance.sqlite");
    const first = new WeeklyAllowanceStore(path, { now: () => nowStart });
    const second = new WeeklyAllowanceStore(path, { now: () => nowStart });
    stores.push(first, second);
    const allowance = grant(first, nowStart, {
      weeklyCapUsdMicros: "100000000",
      maxTradeUsdMicros: "100000000",
    });

    const outcomes = await Promise.allSettled([
      Promise.resolve().then(() =>
        first.reserve(
          reservationInput(allowance.id, nowStart, {
            idempotencyKey: "parallel-a",
            valuation: evidence(nowStart, "60000000", "b"),
          }),
        ),
      ),
      Promise.resolve().then(() =>
        second.reserve(
          reservationInput(allowance.id, nowStart, {
            idempotencyKey: "parallel-b",
            valuation: evidence(nowStart, "60000000", "c"),
          }),
        ),
      ),
    ]);

    expect(outcomes.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((x) => x.status === "rejected")).toHaveLength(1);
    expect(first.usage(allowance.id, nowStart).usedUsdMicros).toBe("60000000");
  });

  it("replays the same idempotency key without spending twice and rejects changed amounts or quotes", () => {
    const store = allowanceStore(() => nowStart);
    const allowance = grant(store, nowStart);
    const exactQuote = evidence(nowStart, "20000000", "d");
    const first = store.reserve(
      reservationInput(allowance.id, nowStart, {
        idempotencyKey: "same-request",
        valuation: exactQuote,
      }),
    );
    const replay = store.reserve(
      reservationInput(allowance.id, nowStart, {
        idempotencyKey: "same-request",
        valuation: exactQuote,
      }),
    );
    expect(replay).toEqual(first);
    expect(store.usage(allowance.id, nowStart).usedUsdMicros).toBe("20000000");
    expect(() =>
      store.reserve(
        reservationInput(allowance.id, nowStart, {
          idempotencyKey: "same-request",
          valuation: evidence(nowStart, "21000000", "e"),
        }),
      ),
    ).toThrow("idempotency_key_conflict");
    expect(() =>
      store.reserve(
        reservationInput(allowance.id, nowStart, {
          idempotencyKey: "same-request",
          valuation: evidence(nowStart, "20000000", "f"),
        }),
      ),
    ).toThrow("idempotency_key_conflict");
  });

  it("revokes access and releases pending reservations; only the owner can revoke", () => {
    const store = allowanceStore(() => nowStart);
    const allowance = grant(store, nowStart);
    const reservation = store.reserve(
      reservationInput(allowance.id, nowStart, {
        idempotencyKey: "pending-swap",
      }),
    );
    expect(store.reservationValid(reservation.id, nowStart)).toBe(true);
    expect(() => store.revoke(OTHER, allowance.id)).toThrow(
      "allowance_not_found",
    );

    const revoked = store.revoke(USER, allowance.id);
    expect(revoked.status).toBe("revoked");
    expect(store.reservationValid(reservation.id, nowStart)).toBe(false);
    expect(store.revoke(USER, allowance.id).version).toBe(revoked.version);
    expect(() =>
      store.reserve(
        reservationInput(allowance.id, nowStart, {
          idempotencyKey: "after-revoke",
        }),
      ),
    ).toThrow("allowance_inactive");
  });

  it("does not commit an in-flight reservation after its grant expires", () => {
    let now = nowStart;
    const store = allowanceStore(() => now);
    const allowance = grant(store, nowStart, { expiresAt: nowStart + 100 });
    const reservation = store.reserve(
      reservationInput(allowance.id, nowStart, {
        idempotencyKey: "expires-in-flight",
      }),
    );
    now = nowStart + 101;

    expect(store.commit(reservation.id)).toBe(false);
    expect(store.reservationValid(reservation.id, now)).toBe(false);
  });

  it("starts weeks at Monday 00:00 UTC and resets usage at the boundary", () => {
    const lastMomentOfSunday = Date.UTC(2026, 10, 22, 23, 59, 59, 999);
    const firstMomentOfMonday = lastMomentOfSunday + 1;
    const weekOne = utcWeekStart(lastMomentOfSunday);
    const weekTwo = utcWeekStart(firstMomentOfMonday);
    expect(weekTwo - weekOne).toBe(7 * 24 * 60 * 60 * 1000);
    expect(new Date(weekTwo).toISOString()).toBe("2026-11-23T00:00:00.000Z");

    let now = lastMomentOfSunday;
    const store = allowanceStore(() => now);
    const allowance = grant(store, now, {
      weeklyCapUsdMicros: "100000000",
      maxTradeUsdMicros: "100000000",
      expiresAt: weekTwo + 30 * 24 * 60 * 60 * 1000,
    });
    store.reserve(
      reservationInput(allowance.id, lastMomentOfSunday, {
        idempotencyKey: "week-one",
        valuation: evidence(lastMomentOfSunday, "90000000", "f"),
      }),
    );
    now = firstMomentOfMonday;
    store.reserve(
      reservationInput(allowance.id, firstMomentOfMonday, {
        idempotencyKey: "week-two",
        valuation: evidence(firstMomentOfMonday, "90000000", "1"),
      }),
    );
    expect(store.usage(allowance.id, now).usedUsdMicros).toBe("90000000");
  });
});
