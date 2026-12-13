import { useEffect, useRef, useState } from "react";
import { lookup, networks, type Network, type Query } from "../data/networks";
import { navigate } from "../state/router";
import "../styles/networks.css";
const kinds = {
  chain: "Network",
  wallet: "Wallet",
  token: "Token",
  transaction: "Transaction",
};
const labels: Record<string, string> = {
  eth: "Balance · ETH",
  network: "Network",
  block: "Block",
  chainId: "Chain ID",
  gasWei: "Gas price · wei",
  codePresent: "Code present",
  bytecodeBytes: "Code · bytes",
  totalSupply: "Total supply",
  includedAt: "Mined in block",
  gasUsed: "Gas used",
  signal: "Review",
};
export function NetworksView() {
  const [network, setNetwork] = useState<Network>("mainnet");
  const [kind, setKind] = useState<Query["kind"]>("chain");
  const [value, setValue] = useState("");
  const [result, setResult] = useState<Record<string, string>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [watch, setWatch] = useState(false);
  const [stamp, setStamp] = useState("");
  const current = useRef<AbortController | null>(null);
  useEffect(() => () => current.current?.abort(), []);
  function reset() {
    current.current?.abort();
    setWatch(false);
    setBusy(false);
    setError("");
    setResult(undefined);
  }
  async function check() {
    const controller = new AbortController();
    current.current?.abort();
    current.current = controller;
    setBusy(true);
    setError("");
    setResult(undefined);
    const text = value.trim();
    const query: Query =
      kind === "chain"
        ? { kind }
        : kind === "transaction"
          ? { kind, hash: text }
          : { kind, address: text };
    try {
      const data = await lookup(network, query, controller.signal);
      if (!controller.signal.aborted) {
        setResult(data);
        setStamp(new Date().toLocaleTimeString());
      }
    } catch (e) {
      if (!controller.signal.aborted) {
        setError(e instanceof Error ? e.message : "RPC unavailable");
        setWatch(false);
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  useEffect(() => {
    if (!watch || busy || !result) return;
    const id = setInterval(() => {
      if (!document.hidden) void check();
    }, 30000);
    return () => clearInterval(id);
  }, [busy, watch, result, network, kind, value]);
  const chain = networks[network];
  return (
    <section className="view rh">
      <div className="rh-top">
        <span>07 / Networks</span>
        <button onClick={() => navigate("overview")}>← Solana overview</button>
      </div>
      <h1>
        Robinhood <em>Chain.</em>
      </h1>
      <p>
        Inspect public data without connecting a wallet. This read-only view
        uses Robinhood Chain RPC, separate from the Solana console.
      </p>
      <div className="rh-panel">
        <div className="rh-top">
          <div>
            {(["mainnet", "testnet"] as const).map((n) => (
              <button
                key={n}
                aria-pressed={network === n}
                onClick={() => {
                  reset();
                  setNetwork(n);
                }}
              >
                {n}
              </button>
            ))}
          </div>
          <span>Chain ID {chain.id}</span>
        </div>
        <div className="rh-kinds">
          {(Object.keys(kinds) as Query["kind"][]).map((k) => (
            <button
              key={k}
              aria-pressed={kind === k}
              onClick={() => {
                reset();
                setKind(k);
                setValue("");
              }}
            >
              {kinds[k]}
            </button>
          ))}
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void check();
          }}
        >
          {kind !== "chain" && (
            <label>
              {kind === "transaction"
                ? "Transaction hash"
                : kind === "token"
                  ? "Token contract"
                  : "Public wallet address"}
              <input
                autoComplete="off"
                spellCheck={false}
                required
                pattern={
                  kind === "transaction"
                    ? "0x[0-9a-fA-F]{64}"
                    : "0x[0-9a-fA-F]{40}"
                }
                placeholder="0x…"
                value={value}
                onChange={(e) => {
                  reset();
                  setValue(e.target.value);
                }}
              />
            </label>
          )}
          <p>
            {kind === "chain"
              ? "Read the latest block and gas price."
              : "Only enter public information. The lookup goes to the public RPC."}{" "}
            Never paste a private key.
          </p>
          <button className="rh-submit" disabled={busy}>
            {busy
              ? "Reading…"
              : kind === "chain"
                ? "Check network ↗"
                : "Inspect " + kinds[kind].toLowerCase() + " ↗"}
          </button>
        </form>
        {error && <p role="alert">{error}</p>}
        {result && (
          <div aria-live="polite">
            <div className="rh-top">
              <span>RPC · {stamp}</span>
              <button onClick={() => setWatch(!watch)} aria-pressed={watch}>
                {watch ? "Stop updates" : "Refresh every 30s"}
              </button>
            </div>
            <dl>
              {Object.entries(result).map(([k, v]) => (
                <div key={k}>
                  <dt>{labels[k] || k}</dt>
                  <dd>{v}</dd>
                </div>
              ))}
            </dl>
          </div>
        )}
        <p>
          {kind === "token"
            ? "Supply and ownership checks cannot determine whether a token is safe. "
            : ""}
          {kind === "transaction"
            ? "Block confirmations do not guarantee finality. "
            : ""}
          <a
            href={
              chain.explorer +
              (result && kind !== "chain"
                ? (kind === "transaction" ? "/tx/" : "/address/") + value.trim()
                : "")
            }
            target="_blank"
            rel="noreferrer"
          >
            Open explorer ↗
          </a>
        </p>
      </div>
    </section>
  );
}
