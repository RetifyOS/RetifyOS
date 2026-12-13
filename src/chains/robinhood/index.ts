// Fixed destinations and operations only. All numeric outputs are decimal strings.
export const networks = {
  mainnet: {
    id: 4663,
    url: "https://rpc.mainnet.chain.robinhood.com/",
    explorer: "https://robinhoodchain.blockscout.com",
  },
  testnet: {
    id: 46630,
    url: "https://rpc.testnet.chain.robinhood.com/",
    explorer: "https://explorer.testnet.chain.robinhood.com",
  },
} as const;
export type Network = keyof typeof networks;
export type Query =
  | { kind: "chain" }
  | { kind: "wallet" | "token"; address: string }
  | { kind: "transaction"; hash: string };
export const addressPattern = /^0x[0-9a-fA-F]{40}$/;
export const hashPattern = /^0x[0-9a-fA-F]{64}$/;
function quantity(v: unknown) {
  if (typeof v !== "string" || !/^0x(0|[1-9a-f][0-9a-f]{0,63})$/i.test(v))
    throw Error("Invalid RPC quantity");
  return BigInt(v);
}
export function units(n: bigint, d: number) {
  const s = n.toString().padStart(d + 1, "0");
  return d
    ? (s.slice(0, -d) + "." + s.slice(-d))
        .replace(/0+$/, "")
        .replace(/[.]$/, "")
    : s;
}
export async function inspect(
  network: Network,
  q: Query,
  signal?: AbortSignal,
  transport: typeof fetch = fetch,
) {
  if (network !== "mainnet" && network !== "testnet")
    throw Error("Unknown Robinhood network");
  const chain = networks[network];
  if (q.kind === "transaction" && !hashPattern.test(q.hash))
    throw Error("Enter a 0x transaction hash with 64 hex digits.");
  if (
    (q.kind === "wallet" || q.kind === "token") &&
    !addressPattern.test(q.address)
  )
    throw Error("Enter a public 0x address with 40 hex digits.");
  const timeout = AbortSignal.timeout(15000);
  const abort = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let seq = 0;
  async function rpc(method: string, params: unknown[] = []): Promise<unknown> {
    const id = ++seq;
    const res = await transport(chain.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method, params, id }),
      redirect: "error",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal: abort,
    });
    if (!res.ok)
      throw Error("RPC unavailable (" + res.status + "). Try again later.");
    const reader = res.body?.getReader();
    if (!reader) throw Error("Missing RPC response");
    let text = "",
      size = 0;
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 524288) {
        await reader.cancel();
        throw Error("RPC response too large");
      }
      text += decoder.decode(value, { stream: true });
    }
    const json = JSON.parse(text + decoder.decode());
    if (
      json?.jsonrpc !== "2.0" ||
      json.id !== id ||
      json.error ||
      !("result" in json)
    )
      throw Error("Invalid response from " + method);
    return json.result;
  }
  if (quantity(await rpc("eth_chainId")) !== BigInt(chain.id))
    throw Error("Robinhood chain ID mismatch");
  const height = quantity(await rpc("eth_blockNumber"));
  const tag = "0x" + height.toString(16);
  const base = { network, chainId: String(chain.id), block: height.toString() };
  if (q.kind === "chain")
    return { ...base, gasWei: quantity(await rpc("eth_gasPrice")).toString() };
  if (q.kind === "transaction") {
    const r = (await rpc("eth_getTransactionReceipt", [q.hash])) as Record<
      string,
      unknown
    > | null;
    if (r === null) return { ...base, status: "Pending or unknown" };
    if (
      typeof r.transactionHash !== "string" ||
      r.transactionHash.toLowerCase() !== q.hash.toLowerCase() ||
      !["0x0", "0x1"].includes(String(r.status)) ||
      typeof r.status !== "string"
    )
      throw Error("Invalid receipt");
    const mined = quantity(r.blockNumber);
    if (mined > height) throw Error("Block changed. Retry lookup.");
    return {
      ...base,
      status: r.status === "0x1" ? "Succeeded" : "Reverted",
      includedAt: String(mined),
      confirmations: String(height - mined + 1n),
      gasUsed: String(quantity(r.gasUsed)),
    };
  }
  const address = q.address;
  const code = await rpc("eth_getCode", [address, tag]);
  if (typeof code !== "string" || !/^0x([a-f0-9]{2})*$/i.test(code))
    throw Error("Invalid bytecode");
  if (q.kind === "wallet")
    return {
      ...base,
      address,
      eth: units(quantity(await rpc("eth_getBalance", [address, tag])), 18),
      codePresent: code === "0x" ? "No" : "Yes",
    };
  if (q.kind !== "token") throw Error("Unsupported operation");
  if (code === "0x")
    return { ...base, address, signal: "No contract code at this address" };
  const read = async (data: string) => {
    const v = await rpc("eth_call", [{ to: address, data }, tag]);
    return typeof v === "string" && /^0x[a-f0-9]{64}$/i.test(v)
      ? BigInt(v)
      : null;
  };
  const [s, d, o] = await Promise.allSettled([
    read("0x18160ddd"),
    read("0x313ce567"),
    read("0x8da5cb5b"),
  ]);
  abort.throwIfAborted();
  const supply = s.status === "fulfilled" ? s.value : null,
    dec = d.status === "fulfilled" ? d.value : null,
    owner = o.status === "fulfilled" ? o.value : null;
  const supported = supply !== null && dec !== null && dec <= 255n;
  return {
    ...base,
    address,
    bytecodeBytes: String((code.length - 2) / 2),
    totalSupply: supported ? units(supply, Number(dec)) : "Unknown",
    decimals: dec !== null && dec <= 255n ? String(dec) : "Unknown",
    owner:
      owner === null || owner >= 1n << 160n
        ? "Unknown"
        : "0x" + owner.toString(16).padStart(40, "0"),
    signal: !supported
      ? "ERC-20 supply or decimals unavailable"
      : owner !== null && owner > 0n && owner < 1n << 160n
        ? "Nonzero owner reported. Review permissions."
        : "Admin privileges unverified",
  };
}
