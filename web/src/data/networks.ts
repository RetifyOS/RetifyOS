import {
  inspect,
  type Network,
  type Query,
} from "../../../src/chains/robinhood/index";
export {
  networks,
  type Network,
  type Query,
} from "../../../src/chains/robinhood/index";
const api = import.meta.env["VITE_RETIFY_API"]?.trim();
export async function lookup(
  network: Network,
  query: Query,
  signal: AbortSignal,
): Promise<Record<string, string>> {
  if (!api) return inspect(network, query, signal);
  const res = await fetch(api + "/robinhood", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ network, query }),
    credentials: "same-origin",
    signal,
  });
  const value = await res.json();
  if (!res.ok || !value.data)
    throw Error(value.error?.message || "Lookup unavailable");
  return value.data;
}
