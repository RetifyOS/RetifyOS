import { z } from "zod";
import { TRADING_CAPABILITIES } from "../agent/types.js";
import type { ToolRegistry } from "../agent/tools/registry.js";
import {
  inspect,
  addressPattern,
  hashPattern,
  type Network,
} from "../chains/robinhood/index.js";
export function registerRobinhood(
  registry: ToolRegistry,
  network: Network,
  transport: typeof fetch = fetch,
) {
  const address = z.string().regex(addressPattern);
  const inputSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("chain") }).strict(),
    z.object({ kind: z.literal("wallet"), address }).strict(),
    z.object({ kind: z.literal("token"), address }).strict(),
    z
      .object({
        kind: z.literal("transaction"),
        hash: z.string().regex(hashPattern),
      })
      .strict(),
  ]);
  registry.register({
    name: "market.robinhood",
    description:
      "Read Robinhood Chain " +
      network +
      " public chain, ETH wallet, token indicators or transaction receipt. No signing. Indicators do not establish safety.",
    inputSchema,
    outputSchema: z.object({
      data: z.record(z.string(), z.string()),
      provenance: z.object({ source: z.string(), observedAt: z.number() }),
    }),
    effect: "read",
    capabilities: [TRADING_CAPABILITIES.MARKET_DATA],
    parallelSafe: true,
    timeoutMs: 16000,
    execute: async (input, context) => ({
      data: await inspect(network, input, context.signal, transport),
      provenance: { source: "robinhood." + network, observedAt: Date.now() },
    }),
  });
  return registry;
}
