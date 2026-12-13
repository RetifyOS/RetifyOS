import { it, expect } from "vitest";
import { inspect } from "../src/chains/robinhood/index.js";
import { loadConfig } from "../src/config/index.js";
import { createStandaloneServer } from "../src/server.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const address = "0x" + "a".repeat(40),
  hash = "0x" + "b".repeat(64);
const fake =
  (extras: Record<string, unknown> = {}): typeof fetch =>
  async (_, init) => {
    const { id, method } = JSON.parse(String(init?.body));
    const data: Record<string, unknown> = {
      eth_chainId: "0xb626",
      eth_blockNumber: "0x12",
      eth_gasPrice: "0x3",
      eth_getCode: "0x",
      eth_getBalance: "0xde0b6b3a7640001",
      ...extras,
    };
    return Response.json({ jsonrpc: "2.0", id, result: data[method] });
  };
it("requires explicit network opt-in", () => {
  expect(loadConfig({}).robinhoodNetwork).toBe("off");
  expect(() => loadConfig({ ROBINHOOD_NETWORK: "invalid" })).toThrow();
});
it("refuses wrong chain", async () => {
  await expect(
    inspect("mainnet", { kind: "chain" }, undefined, fake()),
  ).rejects.toThrow("mismatch");
});
it("preserves wei", async () => {
  expect(
    await inspect("testnet", { kind: "wallet", address }, undefined, fake()),
  ).toMatchObject({ eth: "1.000000000000000001" });
});
it("rejects malformed addresses before RPC", async () => {
  await expect(
    inspect("testnet", { kind: "wallet", address: "abc" }, undefined, fake()),
  ).rejects.toThrow("address");
});
it("flags missing contract", async () => {
  expect(
    await inspect("testnet", { kind: "token", address }, undefined, fake()),
  ).toMatchObject({ signal: "No contract code at this address" });
});
it("does not treat unknown metadata as safe", async () => {
  expect(
    await inspect(
      "testnet",
      { kind: "token", address },
      undefined,
      fake({ eth_getCode: "0x60", eth_call: "0x" }),
    ),
  ).toMatchObject({ owner: "Unknown", totalSupply: "Unknown" });
});
it("flags nonzero owner", async () => {
  expect(
    await inspect(
      "testnet",
      { kind: "token", address },
      undefined,
      fake({ eth_getCode: "0x60", eth_call: "0x" + "1".padStart(64, "0") }),
    ),
  ).toMatchObject({
    totalSupply: "0.1",
    signal: expect.stringContaining("Nonzero"),
  });
});
it("reports unconfirmed or unknown receipts", async () => {
  expect(
    await inspect(
      "testnet",
      { kind: "transaction", hash },
      undefined,
      fake({ eth_getTransactionReceipt: null }),
    ),
  ).toMatchObject({ status: "Pending or unknown" });
});
it("checks receipt identity", async () => {
  await expect(
    inspect(
      "testnet",
      { kind: "transaction", hash },
      undefined,
      fake({ eth_getTransactionReceipt: { transactionHash: address } }),
    ),
  ).rejects.toThrow("receipt");
});
it("counts confirmations on reverted receipts", async () => {
  expect(
    await inspect(
      "testnet",
      { kind: "transaction", hash },
      undefined,
      fake({
        eth_getTransactionReceipt: {
          transactionHash: hash,
          blockNumber: "0x10",
          gasUsed: "0x1",
          status: "0x0",
        },
      }),
    ),
  ).toMatchObject({ status: "Reverted", confirmations: "3" });
});
it("honors auth, configured network and read-only input on both APIs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rh-test-"));
  const app = await createStandaloneServer(
    loadConfig({
      DATA_DIR: dir,
      ROBINHOOD_NETWORK: "testnet",
      API_BEARER_TOKEN: "test-local-only",
      API_SCOPES: "tool:invoke,agent:read,tool:read",
    }),
    { rpcFetch: fake() },
  );
  try {
    const url = "/api/robinhood",
      headers = { authorization: "Bearer test-local-only" },
      payload = { network: "testnet", query: { kind: "chain" } };
    expect(
      (await app.inject({ method: "POST", url, payload })).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: "POST",
          url,
          payload: { ...payload, network: "mainnet" },
          headers,
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (await app.inject({ method: "POST", url, payload, headers })).json(),
    ).toMatchObject({ data: { gasWei: "3" } });
    const tool = "/v1/tools/market.robinhood/invoke";
    expect(
      (
        await app.inject({
          method: "POST",
          url: tool,
          payload: payload.query,
          headers,
        })
      ).json(),
    ).toMatchObject({ ok: true, data: { data: { chainId: "46630" } } });
    expect(
      (
        await app.inject({
          method: "POST",
          url: tool,
          payload: { kind: "chain", method: "eth_sendTransaction" },
          headers,
        })
      ).json(),
    ).toMatchObject({ ok: false });
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
