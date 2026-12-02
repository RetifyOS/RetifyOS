import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { USDC_MINT, WSOL_MINT } from "../kernel/money.js";
import { isPublicKey } from "../signer/transaction.js";

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const DEFAULT_PRICE_MAX_AGE_MS = 30_000;
const MAX_ORDER_LIFETIME_MS = 30 * DAY_MS;

export type ConditionalOrderStatus =
  | "awaiting-confirmation"
  | "armed"
  | "triggering"
  | "creating-execution"
  | "awaiting-approval"
  | "completed"
  | "cancelled"
  | "expired"
  | "failed";

export interface ConditionalOrder {
  readonly id: string;
  readonly owner: string;
  readonly idempotencyKey: string;
  readonly inputMint: string;
  readonly outputMint: string;
  readonly triggerMint: string;
  readonly direction: "above" | "below";
  /** USD value in micro-dollars; 200 USD is "200000000". */
  readonly triggerPriceMicros: string;
  readonly amountMode: "fixed" | "fraction";
  readonly fixedAmountIn?: string;
  readonly fractionBps?: number;
  readonly maxAmountIn: string;
  readonly maxSlippageBps: number;
  readonly expiresAt: number;
  status: ConditionalOrderStatus;
  version: number;
  createdAt: number;
  updatedAt: number;
  triggeredAt?: number;
  observedPriceMicros?: string;
  priceSource?: string;
  amountIn?: string | undefined;
  quoteId?: string | undefined;
  quoteExpiresAt?: number | undefined;
  executionId?: string;
  lastError?: string | undefined;
}

export interface PriceObservation {
  readonly priceMicros: string;
  readonly observedAt: number;
  readonly source: string;
  readonly slot?: string;
}

export interface ConditionalTradingPort {
  balance(owner: string, mint: string): Promise<bigint>;
  quote(input: {
    side: "buy" | "sell";
    inputMint: string;
    outputMint: string;
    amountIn: bigint;
    slippageBps: number;
  }): Promise<{ id: string; expiresAt: number }>;
  execute(
    quoteId: string,
    options: { idempotencyKey: string; actor: string; dryRun: false },
  ): Promise<{ id: string; state: string }>;
}

const serialize = (value: unknown) => JSON.stringify(value);
const deserialize = <T>(value: string) => JSON.parse(value) as T;

/**
 * Durable conditional-order records. State changes use BEGIN IMMEDIATE and
 * compare-and-set so duplicate workers cannot claim the same trigger twice.
 */
export class ConditionalOrderStore {
  readonly #db: DatabaseSync;
  #closed = false;

  constructor(path = ":memory:") {
    this.#db = new DatabaseSync(path);
    this.#db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;",
    );
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS conditional_orders (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        status TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS conditional_orders_owner ON conditional_orders(owner, expires_at);
      CREATE INDEX IF NOT EXISTS conditional_orders_status ON conditional_orders(status, expires_at);
    `);
  }

  create(order: ConditionalOrder): ConditionalOrder {
    this.#db
      .prepare(
        "INSERT INTO conditional_orders(id,owner,status,expires_at,idempotency_key,payload) VALUES(?,?,?,?,?,?)",
      )
      .run(
        order.id,
        order.owner,
        order.status,
        order.expiresAt,
        order.idempotencyKey,
        serialize(order),
      );
    return order;
  }

  get(id: string): ConditionalOrder | undefined {
    const row = this.#db
      .prepare("SELECT payload FROM conditional_orders WHERE id=?")
      .get(id) as { payload?: string } | undefined;
    return row?.payload
      ? deserialize<ConditionalOrder>(row.payload)
      : undefined;
  }

  getByIdempotencyKey(key: string): ConditionalOrder | undefined {
    const row = this.#db
      .prepare("SELECT payload FROM conditional_orders WHERE idempotency_key=?")
      .get(key) as { payload?: string } | undefined;
    return row?.payload
      ? deserialize<ConditionalOrder>(row.payload)
      : undefined;
  }

  list(owner: string): ConditionalOrder[] {
    const rows = this.#db
      .prepare(
        "SELECT payload FROM conditional_orders WHERE owner=? ORDER BY rowid DESC",
      )
      .all(owner) as { payload: string }[];
    return rows.map((row) => deserialize<ConditionalOrder>(row.payload));
  }

  active(): ConditionalOrder[] {
    const rows = this.#db
      .prepare(
        "SELECT payload FROM conditional_orders WHERE status IN ('armed','triggering','creating-execution') ORDER BY rowid",
      )
      .all() as { payload: string }[];
    return rows.map((row) => deserialize<ConditionalOrder>(row.payload));
  }

  transition(
    id: string,
    expected: ConditionalOrderStatus | readonly ConditionalOrderStatus[],
    patch: Partial<ConditionalOrder>,
    now: number,
  ): ConditionalOrder | undefined {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const old = this.get(id);
      const allowed = Array.isArray(expected) ? expected : [expected];
      if (!old || !allowed.includes(old.status)) {
        this.#db.exec("COMMIT");
        return undefined;
      }
      const next: ConditionalOrder = {
        ...old,
        ...patch,
        version: old.version + 1,
        updatedAt: now,
      };
      const result = this.#db
        .prepare(
          "UPDATE conditional_orders SET status=?,expires_at=?,payload=? WHERE id=? AND status=?",
        )
        .run(next.status, next.expiresAt, serialize(next), id, old.status);
      if (Number(result.changes) !== 1) throw new Error("order_state_conflict");
      this.#db.exec("COMMIT");
      return next;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#db.close();
    this.#closed = true;
  }
}

export interface NewConditionalOrder {
  readonly inputMint: string;
  readonly outputMint: string;
  readonly triggerMint: string;
  readonly direction: "above" | "below";
  readonly triggerPriceMicros: string;
  readonly amount:
    | { readonly mode: "fixed"; readonly amountIn: string }
    | { readonly mode: "fraction"; readonly fractionBps: number };
  readonly maxAmountIn: string;
  readonly maxSlippageBps: number;
  readonly expiresAt: number;
}

/**
 * A threshold order creates a fresh quote only after the trigger, then opens the
 * repository's existing exact-transaction approval flow. It never signs or
 * broadcasts. A caller must confirm the specification before it becomes armed.
 */
export class ConditionalOrderService {
  #running = false;
  readonly #store: ConditionalOrderStore;
  readonly #trading: ConditionalTradingPort;
  readonly #price: (mint: string) => Promise<PriceObservation | undefined>;
  readonly #now: () => number;
  readonly #maxPriceAgeMs: number;
  readonly #approvalRequired: () => boolean;

  constructor(options: {
    store: ConditionalOrderStore;
    trading: ConditionalTradingPort;
    price: (mint: string) => Promise<PriceObservation | undefined>;
    now?: () => number;
    maxPriceAgeMs?: number;
    /** Must reflect the live policy; conditional orders refuse when false. */
    approvalRequired: () => boolean;
  }) {
    this.#store = options.store;
    this.#trading = options.trading;
    this.#price = options.price;
    this.#now = options.now ?? Date.now;
    this.#maxPriceAgeMs = options.maxPriceAgeMs ?? DEFAULT_PRICE_MAX_AGE_MS;
    this.#approvalRequired = options.approvalRequired;
  }

  create(owner: string, idempotencyKey: string, input: NewConditionalOrder) {
    const existing = this.#store.getByIdempotencyKey(idempotencyKey);
    if (existing) {
      if (existing.owner !== owner) throw new Error("idempotency_key_conflict");
      return existing;
    }
    if (!owner.trim()) throw new Error("owner_required");
    if (!idempotencyKey.trim() || idempotencyKey.length > 200)
      throw new Error("invalid_idempotency_key");
    if (!this.#approvalRequired())
      throw new Error("approval_required_for_conditional_orders");
    if (!isPublicKey(input.inputMint) || !isPublicKey(input.outputMint))
      throw new Error("invalid_mint");
    const validPair =
      (input.inputMint === WSOL_MINT && input.outputMint === USDC_MINT) ||
      (input.inputMint === USDC_MINT && input.outputMint === WSOL_MINT);
    if (!validPair) throw new Error("only_sol_usdc_pair_supported");
    if (input.triggerMint !== WSOL_MINT)
      throw new Error("unsupported_trigger_mint");
    if (
      (input.inputMint === WSOL_MINT && input.direction !== "above") ||
      (input.inputMint === USDC_MINT && input.direction !== "below")
    )
      throw new Error("trigger_direction_does_not_match_trade_side");
    const target = positiveInteger(
      input.triggerPriceMicros,
      "trigger_price_invalid",
    );
    const maxAmount = positiveInteger(input.maxAmountIn, "max_amount_invalid");
    if (
      !Number.isSafeInteger(input.maxSlippageBps) ||
      input.maxSlippageBps < 0 ||
      input.maxSlippageBps > 10_000
    )
      throw new Error("slippage_invalid");
    let amountMode: ConditionalOrder["amountMode"],
      fixedAmountIn: string | undefined,
      fractionBps: number | undefined;
    if (input.amount.mode === "fixed") {
      const fixed = positiveInteger(input.amount.amountIn, "amount_invalid");
      if (fixed > maxAmount) throw new Error("amount_exceeds_maximum");
      amountMode = "fixed";
      fixedAmountIn = fixed.toString();
    } else {
      if (
        !Number.isInteger(input.amount.fractionBps) ||
        input.amount.fractionBps < 1 ||
        input.amount.fractionBps > 10_000
      )
        throw new Error("fraction_invalid");
      amountMode = "fraction";
      fractionBps = input.amount.fractionBps;
    }
    const now = this.#now();
    if (
      !Number.isSafeInteger(input.expiresAt) ||
      input.expiresAt <= now ||
      input.expiresAt > now + MAX_ORDER_LIFETIME_MS
    )
      throw new Error("expiry_out_of_range");
    return this.#store.create({
      id: randomUUID(),
      owner,
      idempotencyKey,
      inputMint: input.inputMint,
      outputMint: input.outputMint,
      triggerMint: input.triggerMint,
      direction: input.direction,
      triggerPriceMicros: target.toString(),
      amountMode,
      ...(fixedAmountIn ? { fixedAmountIn } : {}),
      ...(fractionBps !== undefined ? { fractionBps } : {}),
      maxAmountIn: maxAmount.toString(),
      maxSlippageBps: input.maxSlippageBps,
      expiresAt: input.expiresAt,
      status: "awaiting-confirmation",
      version: 0,
      createdAt: now,
      updatedAt: now,
    });
  }

  get(owner: string, id: string): ConditionalOrder | undefined {
    const row = this.#store.get(id);
    return row?.owner === owner ? row : undefined;
  }

  list(owner: string): ConditionalOrder[] {
    return this.#store.list(owner);
  }

  confirm(owner: string, id: string): ConditionalOrder {
    const row = this.#owned(owner, id);
    const updated = this.#store.transition(
      id,
      "awaiting-confirmation",
      { status: "armed" },
      this.#now(),
    );
    if (!updated)
      throw new Error(
        row.status === "awaiting-confirmation"
          ? "order_state_conflict"
          : "order_not_confirmable",
      );
    return updated;
  }

  cancel(owner: string, id: string): ConditionalOrder {
    const row = this.#owned(owner, id);
    const updated = this.#store.transition(
      id,
      ["awaiting-confirmation", "armed", "triggering"],
      { status: "cancelled" },
      this.#now(),
    );
    if (!updated) {
      if (
        row.status === "awaiting-approval" ||
        row.status === "creating-execution"
      )
        throw new Error("deny_or_cancel_the_linked_execution_separately");
      throw new Error("order_not_cancellable");
    }
    return updated;
  }

  async tick(): Promise<{
    scanned: number;
    triggered: number;
    awaitingApproval: number;
    failed: number;
  }> {
    if (this.#running)
      return { scanned: 0, triggered: 0, awaitingApproval: 0, failed: 0 };
    this.#running = true;
    const result = { scanned: 0, triggered: 0, awaitingApproval: 0, failed: 0 };
    try {
      const now = this.#now();
      for (const row of this.#store.active()) {
        result.scanned++;
        try {
          if (row.expiresAt <= now) {
            this.#store.transition(
              row.id,
              ["armed", "triggering", "creating-execution"],
              { status: "expired" },
              now,
            );
            continue;
          }
          let claimed = row;
          if (row.status === "armed") {
            const observation = await this.#price(row.triggerMint);
            if (!isFreshPrice(observation, this.#now(), this.#maxPriceAgeMs))
              continue;
            if (!isTriggered(row, BigInt(observation.priceMicros))) continue;
            const transitioned = this.#store.transition(
              row.id,
              "armed",
              {
                status: "triggering",
                triggeredAt: this.#now(),
                observedPriceMicros: observation.priceMicros,
                priceSource: observation.source,
              },
              this.#now(),
            );
            if (!transitioned) continue;
            claimed = transitioned;
            result.triggered++;
          }
          const current = this.#store.get(claimed.id);
          if (!current || current.status === "cancelled") continue;
          if (
            current.status === "triggering" ||
            current.status === "creating-execution"
          ) {
            const created = await this.#createExecution(current);
            if (created) result.awaitingApproval++;
          }
        } catch (error) {
          result.failed++;
          const current = this.#store.get(row.id);
          if (current?.status === "triggering")
            this.#store.transition(
              row.id,
              "triggering",
              { status: "armed", lastError: safeError(error) },
              this.#now(),
            );
          else if (current?.status === "creating-execution")
            this.#store.transition(
              row.id,
              "creating-execution",
              { lastError: safeError(error) },
              this.#now(),
            );
        }
      }
    } finally {
      this.#running = false;
    }
    return result;
  }

  async #createExecution(order: ConditionalOrder): Promise<boolean> {
    let current = this.#store.get(order.id);
    if (
      !current ||
      (current.status !== "triggering" &&
        current.status !== "creating-execution")
    )
      return false;
    if (!this.#approvalRequired())
      throw new Error("approval_required_for_conditional_orders");

    if (
      current.status === "creating-execution" &&
      current.quoteExpiresAt !== undefined &&
      current.quoteExpiresAt <= this.#now()
    ) {
      // The pinned quote died before its execution existed. Quotes cannot be
      // revived, so fall back to triggering and take a fresh one instead of
      // retrying the dead quote on every tick until the order itself expires.
      const reset = this.#store.transition(
        current.id,
        "creating-execution",
        {
          status: "triggering",
          amountIn: undefined,
          quoteId: undefined,
          quoteExpiresAt: undefined,
        },
        this.#now(),
      );
      if (!reset) return false;
      current = reset;
    }

    if (current.status === "triggering") {
      const balance = await this.#trading.balance(
        current.owner,
        current.inputMint,
      );
      const max = BigInt(current.maxAmountIn);
      const requested =
        current.amountMode === "fixed"
          ? BigInt(current.fixedAmountIn!)
          : (balance * BigInt(current.fractionBps!)) / 10_000n;
      const amountIn = requested > max ? max : requested;
      if (amountIn <= 0n) throw new Error("amount_resolved_to_zero");
      if (amountIn > balance) throw new Error("insufficient_balance");
      const quote = await this.#trading.quote({
        side: current.inputMint === WSOL_MINT ? "sell" : "buy",
        inputMint: current.inputMint,
        outputMint: current.outputMint,
        amountIn,
        slippageBps: current.maxSlippageBps,
      });
      if (quote.expiresAt <= this.#now()) throw new Error("quote_expired");
      const pinned = this.#store.transition(
        current.id,
        "triggering",
        {
          status: "creating-execution",
          amountIn: amountIn.toString(),
          quoteId: quote.id,
          quoteExpiresAt: quote.expiresAt,
        },
        this.#now(),
      );
      if (!pinned) return false;
      current = pinned;
    }

    const execution = await this.#trading.execute(current.quoteId!, {
      idempotencyKey: `conditional-order-${current.id}`,
      actor: current.owner,
      dryRun: false,
    });
    if (execution.state !== "awaiting-approval") {
      this.#store.transition(
        current.id,
        "creating-execution",
        {
          status: "failed",
          executionId: execution.id,
          lastError: "exact_user_approval_unavailable",
        },
        this.#now(),
      );
      return false;
    }
    const saved = this.#store.transition(
      current.id,
      "creating-execution",
      {
        status: "awaiting-approval",
        executionId: execution.id,
        lastError: undefined,
      },
      this.#now(),
    );
    return !!saved;
  }

  #owned(owner: string, id: string): ConditionalOrder {
    const row = this.#store.get(id);
    if (!row || row.owner !== owner) throw new Error("order_not_found");
    return row;
  }
}

export interface WeeklyAllowance {
  readonly id: string;
  readonly owner: string;
  readonly account: string;
  readonly inputMint: string;
  readonly outputMint: string;
  /** Aggregate cap in micro-USD. 100 USD is "100000000". */
  readonly weeklyCapUsdMicros: string;
  readonly maxTradeUsdMicros: string;
  readonly expiresAt: number;
  readonly approvedBy: string;
  status: "active" | "revoked" | "expired";
  version: number;
  createdAt: number;
  revokedAt?: number;
}

export interface BudgetValuationEvidence {
  readonly usdMicros: string;
  readonly observedAt: number;
  readonly source: string;
  /** Hash of the exact fresh quote used to value this swap. */
  readonly quoteHash: string;
}

export interface AllowanceReservation {
  readonly id: string;
  readonly allowanceId: string;
  readonly owner: string;
  readonly idempotencyKey: string;
  readonly weekStart: number;
  readonly usdMicros: string;
  readonly quoteHash: string;
  readonly status: "reserved" | "committed" | "released";
  readonly createdAt: number;
}

/** UTC weeks start Monday 00:00:00.000, independent of local time/DST. */
export function utcWeekStart(now: number): number {
  const day = new Date(now).getUTCDay();
  const daysSinceMonday = (day + 6) % 7;
  const midnight = Date.UTC(
    new Date(now).getUTCFullYear(),
    new Date(now).getUTCMonth(),
    new Date(now).getUTCDate(),
  );
  return midnight - daysSinceMonday * DAY_MS;
}

/**
 * Atomic, revocable weekly USD-notional ledger for the SOL/USDC pair.
 * Valuation is supplied by the caller and must include fresh quote evidence;
 * no absent/stale oracle value is guessed or treated as zero.
 */
export class WeeklyAllowanceStore {
  readonly #db: DatabaseSync;
  #closed = false;
  readonly #maxValuationAgeMs: number;
  readonly #now: () => number;

  constructor(
    path = ":memory:",
    options: { now?: () => number; maxValuationAgeMs?: number } = {},
  ) {
    this.#db = new DatabaseSync(path);
    this.#now = options.now ?? Date.now;
    this.#maxValuationAgeMs =
      options.maxValuationAgeMs ?? DEFAULT_PRICE_MAX_AGE_MS;
    this.#db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;",
    );
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS weekly_allowances (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        status TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS weekly_allowances_owner ON weekly_allowances(owner, status);
      CREATE TABLE IF NOT EXISTS allowance_reservations (
        id TEXT PRIMARY KEY,
        allowance_id TEXT NOT NULL,
        owner TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        week_start INTEGER NOT NULL,
        usd_micros TEXT NOT NULL,
        status TEXT NOT NULL,
        payload TEXT NOT NULL,
        UNIQUE(allowance_id, idempotency_key),
        FOREIGN KEY(allowance_id) REFERENCES weekly_allowances(id)
      );
      CREATE INDEX IF NOT EXISTS allowance_spend_week ON allowance_reservations(allowance_id, week_start, status);
    `);
  }

  create(input: {
    owner: string;
    account: string;
    weeklyCapUsdMicros: string;
    maxTradeUsdMicros: string;
    expiresAt: number;
    approvedBy: string;
  }): WeeklyAllowance {
    if (!input.owner.trim() || !input.approvedBy.trim())
      throw new Error("allowance_approval_required");
    if (!isPublicKey(input.account)) throw new Error("invalid_account");
    const weeklyCap = positiveInteger(
      input.weeklyCapUsdMicros,
      "weekly_cap_invalid",
    );
    const maxTrade = positiveInteger(
      input.maxTradeUsdMicros,
      "max_trade_invalid",
    );
    if (maxTrade > weeklyCap) throw new Error("max_trade_exceeds_weekly_cap");
    const now = this.#now();
    if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now)
      throw new Error("allowance_expiry_invalid");
    const allowance: WeeklyAllowance = {
      id: randomUUID(),
      owner: input.owner,
      account: input.account,
      inputMint: WSOL_MINT,
      outputMint: USDC_MINT,
      weeklyCapUsdMicros: weeklyCap.toString(),
      maxTradeUsdMicros: maxTrade.toString(),
      expiresAt: input.expiresAt,
      approvedBy: input.approvedBy,
      status: "active",
      version: 0,
      createdAt: now,
    };
    this.#db
      .prepare(
        "INSERT INTO weekly_allowances(id,owner,status,payload) VALUES(?,?,?,?)",
      )
      .run(
        allowance.id,
        allowance.owner,
        allowance.status,
        serialize(allowance),
      );
    return allowance;
  }

  get(id: string): WeeklyAllowance | undefined {
    const row = this.#db
      .prepare("SELECT payload FROM weekly_allowances WHERE id=?")
      .get(id) as { payload?: string } | undefined;
    return row?.payload ? deserialize<WeeklyAllowance>(row.payload) : undefined;
  }

  list(owner: string): WeeklyAllowance[] {
    const rows = this.#db
      .prepare(
        "SELECT payload FROM weekly_allowances WHERE owner=? ORDER BY rowid DESC",
      )
      .all(owner) as { payload: string }[];
    return rows.map((row) => deserialize<WeeklyAllowance>(row.payload));
  }

  reserve(input: {
    allowanceId: string;
    owner: string;
    account: string;
    inputMint: string;
    outputMint: string;
    idempotencyKey: string;
    valuation: BudgetValuationEvidence;
  }): AllowanceReservation {
    const now = this.#now();
    if (!input.idempotencyKey.trim() || input.idempotencyKey.length > 200)
      throw new Error("invalid_idempotency_key");
    const notional = positiveInteger(
      input.valuation.usdMicros,
      "valuation_invalid",
    );
    if (
      !input.valuation.source.trim() ||
      !/^[a-f0-9]{64}$/i.test(input.valuation.quoteHash) ||
      !Number.isSafeInteger(input.valuation.observedAt) ||
      input.valuation.observedAt > now + 1_000 ||
      now - input.valuation.observedAt > this.#maxValuationAgeMs
    )
      throw new Error("fresh_quote_valuation_required");

    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const oldReservation = this.#db
        .prepare(
          "SELECT payload FROM allowance_reservations WHERE allowance_id=? AND idempotency_key=?",
        )
        .get(input.allowanceId, input.idempotencyKey) as
        { payload?: string } | undefined;
      if (oldReservation?.payload) {
        const old = deserialize<AllowanceReservation>(oldReservation.payload);
        if (
          old.owner !== input.owner ||
          old.usdMicros !== notional.toString() ||
          old.quoteHash !== input.valuation.quoteHash ||
          old.status === "released"
        )
          throw new Error("idempotency_key_conflict");
        this.#db.exec("COMMIT");
        return old;
      }

      const row = this.#db
        .prepare("SELECT payload FROM weekly_allowances WHERE id=?")
        .get(input.allowanceId) as { payload?: string } | undefined;
      if (!row?.payload) throw new Error("allowance_not_found");
      const allowance = deserialize<WeeklyAllowance>(row.payload);
      if (
        allowance.owner !== input.owner ||
        allowance.account !== input.account
      )
        throw new Error("allowance_scope_mismatch");
      if (allowance.status !== "active" || allowance.expiresAt <= now)
        throw new Error("allowance_inactive");
      const pairAllowed =
        (input.inputMint === allowance.inputMint &&
          input.outputMint === allowance.outputMint) ||
        (input.inputMint === allowance.outputMint &&
          input.outputMint === allowance.inputMint);
      if (!pairAllowed) throw new Error("allowance_pair_denied");
      if (notional > BigInt(allowance.maxTradeUsdMicros))
        throw new Error("allowance_trade_cap_exceeded");

      const weekStart = utcWeekStart(now);
      const rows = this.#db
        .prepare(
          "SELECT usd_micros FROM allowance_reservations WHERE allowance_id=? AND week_start=? AND status IN ('reserved','committed')",
        )
        .all(input.allowanceId, weekStart) as { usd_micros: string }[];
      const used = rows.reduce((sum, row) => sum + BigInt(row.usd_micros), 0n);
      if (used + notional > BigInt(allowance.weeklyCapUsdMicros))
        throw new Error("weekly_cap_exceeded");
      const reservation: AllowanceReservation = {
        id: randomUUID(),
        allowanceId: allowance.id,
        owner: input.owner,
        idempotencyKey: input.idempotencyKey,
        weekStart,
        usdMicros: notional.toString(),
        quoteHash: input.valuation.quoteHash,
        status: "reserved",
        createdAt: now,
      };
      this.#db
        .prepare(
          "INSERT INTO allowance_reservations(id,allowance_id,owner,idempotency_key,week_start,usd_micros,status,payload) VALUES(?,?,?,?,?,?,?,?)",
        )
        .run(
          reservation.id,
          reservation.allowanceId,
          reservation.owner,
          reservation.idempotencyKey,
          reservation.weekStart,
          reservation.usdMicros,
          reservation.status,
          serialize(reservation),
        );
      this.#db.exec("COMMIT");
      return reservation;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  commit(reservationId: string): boolean {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.#db
        .prepare("SELECT payload FROM allowance_reservations WHERE id=?")
        .get(reservationId) as { payload?: string } | undefined;
      if (!row?.payload) {
        this.#db.exec("COMMIT");
        return false;
      }
      const reservation = deserialize<AllowanceReservation>(row.payload);
      const grantRow = this.#db
        .prepare("SELECT payload FROM weekly_allowances WHERE id=?")
        .get(reservation.allowanceId) as { payload?: string } | undefined;
      const grant = grantRow?.payload
        ? deserialize<WeeklyAllowance>(grantRow.payload)
        : undefined;
      if (
        reservation.status !== "reserved" ||
        !grant ||
        grant.status !== "active" ||
        grant.expiresAt <= this.#now()
      ) {
        this.#db.exec("COMMIT");
        return false;
      }
      const next: AllowanceReservation = {
        ...reservation,
        status: "committed",
      };
      this.#db
        .prepare(
          "UPDATE allowance_reservations SET status='committed',payload=? WHERE id=? AND status='reserved'",
        )
        .run(serialize(next), reservationId);
      this.#db.exec("COMMIT");
      return true;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  release(reservationId: string): boolean {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.#db
        .prepare("SELECT payload FROM allowance_reservations WHERE id=?")
        .get(reservationId) as { payload?: string } | undefined;
      if (!row?.payload) {
        this.#db.exec("COMMIT");
        return false;
      }
      const reservation = deserialize<AllowanceReservation>(row.payload);
      if (reservation.status !== "reserved") {
        this.#db.exec("COMMIT");
        return false;
      }
      const next: AllowanceReservation = { ...reservation, status: "released" };
      const result = this.#db
        .prepare(
          "UPDATE allowance_reservations SET status='released',payload=? WHERE id=? AND status='reserved'",
        )
        .run(serialize(next), reservationId);
      this.#db.exec("COMMIT");
      return Number(result.changes) === 1;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  revoke(owner: string, id: string): WeeklyAllowance {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.#db
        .prepare("SELECT payload FROM weekly_allowances WHERE id=?")
        .get(id) as { payload?: string } | undefined;
      if (!row?.payload) throw new Error("allowance_not_found");
      const old = deserialize<WeeklyAllowance>(row.payload);
      if (old.owner !== owner) throw new Error("allowance_not_found");
      if (old.status === "revoked") {
        this.#db.exec("COMMIT");
        return old;
      }
      const now = this.#now();
      const next: WeeklyAllowance = {
        ...old,
        status: "revoked",
        version: old.version + 1,
        revokedAt: now,
      };
      this.#db
        .prepare(
          "UPDATE weekly_allowances SET status='revoked',payload=? WHERE id=? AND status='active'",
        )
        .run(serialize(next), id);
      const pending = this.#db
        .prepare(
          "SELECT id,payload FROM allowance_reservations WHERE allowance_id=? AND status='reserved'",
        )
        .all(id) as { id: string; payload: string }[];
      const release = this.#db.prepare(
        "UPDATE allowance_reservations SET status='released',payload=? WHERE id=? AND status='reserved'",
      );
      for (const item of pending) {
        const reservation = deserialize<AllowanceReservation>(item.payload);
        release.run(serialize({ ...reservation, status: "released" }), item.id);
      }
      this.#db.exec("COMMIT");
      return next;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  reservationValid(reservationId: string, now = this.#now()): boolean {
    const row = this.#db
      .prepare("SELECT payload FROM allowance_reservations WHERE id=?")
      .get(reservationId) as { payload?: string } | undefined;
    if (!row?.payload) return false;
    const reservation = deserialize<AllowanceReservation>(row.payload);
    const grant = this.get(reservation.allowanceId);
    return (
      reservation.status === "reserved" &&
      !!grant &&
      grant.status === "active" &&
      grant.expiresAt > now
    );
  }

  usage(
    id: string,
    now = this.#now(),
  ): {
    weekStart: number;
    weekEndsAt: number;
    capUsdMicros: string;
    usedUsdMicros: string;
    remainingUsdMicros: string;
  } {
    const allowance = this.get(id);
    if (!allowance) throw new Error("allowance_not_found");
    const weekStart = utcWeekStart(now);
    const rows = this.#db
      .prepare(
        "SELECT usd_micros FROM allowance_reservations WHERE allowance_id=? AND week_start=? AND status IN ('reserved','committed')",
      )
      .all(id, weekStart) as { usd_micros: string }[];
    const used = rows.reduce((sum, row) => sum + BigInt(row.usd_micros), 0n);
    const cap = BigInt(allowance.weeklyCapUsdMicros);
    return {
      weekStart,
      weekEndsAt: weekStart + WEEK_MS,
      capUsdMicros: cap.toString(),
      usedUsdMicros: used.toString(),
      remainingUsdMicros: (cap > used ? cap - used : 0n).toString(),
    };
  }

  close(): void {
    if (this.#closed) return;
    this.#db.close();
    this.#closed = true;
  }
}

function positiveInteger(raw: string, code: string): bigint {
  if (typeof raw !== "string" || !/^[1-9][0-9]*$/.test(raw))
    throw new Error(code);
  return BigInt(raw);
}

function isFreshPrice(
  price: PriceObservation | undefined,
  now: number,
  maxAgeMs: number,
): price is PriceObservation {
  if (!price || !price.source.trim()) return false;
  try {
    if (positiveInteger(price.priceMicros, "price_invalid") <= 0n) return false;
  } catch {
    return false;
  }
  return (
    Number.isSafeInteger(price.observedAt) &&
    price.observedAt <= now + 1_000 &&
    now - price.observedAt <= maxAgeMs
  );
}

function isTriggered(order: ConditionalOrder, price: bigint): boolean {
  const target = BigInt(order.triggerPriceMicros);
  return order.direction === "above" ? price >= target : price <= target;
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 240);
}
