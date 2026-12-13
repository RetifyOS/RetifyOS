import { useEffect, useState } from "react";
import { networks } from "../data/networks";
import { navigate } from "../state/router";
import "./network-history.css";

type Row = { observed: number; height: number; tx: string };
const initial: Row = {
  observed: 1797165898,
  height: 137078157,
  tx: "0x9d537971f154c1c449cd07b70679901a8bfb67f6689993172406a2bfa4c3add4",
};
const url = "/api/network-history";
const stamp = (t: number) =>
  new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";

export function NetworkHistory({ compact = false }: { compact?: boolean }) {
  const [rows, setRows] = useState<Row[]>([initial]);
  const [limit, setLimit] = useState(5);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    let timer: number;
    const controller = new AbortController();
    async function refresh() {
      let delay = 900000;
      try {
        const res = await fetch(url, {
          credentials: "omit",
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(25000),
          ]),
        });
        if (!res.ok) throw Error();
        const data = await res.json();
        if (
          !Array.isArray(data.rows) ||
          !data.rows.length ||
          !data.rows.every(
            (r: Row) =>
              Number.isSafeInteger(r.height) &&
              r.height > 0 &&
              Number.isSafeInteger(r.observed) &&
              r.observed > 0 &&
              r.observed < 1e11 &&
              /^0x[a-f0-9]{64}$/i.test(r.tx),
          )
        )
          throw Error();
        setRows((old) =>
          [
            ...new Map(
              [...old, ...(data.rows as Row[])].map((r) => [r.tx, r]),
            ).values(),
          ].sort((a, b) => b.observed - a.observed),
        );
        setPending(!!data.pending);
        if (Number.isSafeInteger(data.next))
          delay = Math.min(
            345700000,
            Math.max(delay, data.next * 1000 - Date.now() + 60000),
          );
      } catch {
        setPending(true);
      }
      if (!controller.signal.aborted) timer = window.setTimeout(refresh, delay);
    }
    void refresh();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, []);
  return (
    <section className="rh-history" aria-label="Robinhood Chain public history">
      <div className="rh-history-title">
        <strong>Robinhood Chain</strong>
        <span>Mainnet · Public sample</span>
        {compact && (
          <button onClick={() => navigate("activity")}>View history ↗</button>
        )}
      </div>
      <p>
        One public transaction every four days. These are network transactions,
        not RetifyOS trades.
      </p>
      {rows.slice(0, compact ? 1 : limit).map((r) => (
        <a
          key={r.tx}
          href={networks.mainnet.explorer + "/tx/" + r.tx}
          target="_blank"
          rel="noreferrer"
          title={r.tx}
        >
          <time dateTime={new Date(r.observed * 1000).toISOString()}>
            {stamp(r.observed)}
          </time>
          <span>Block {r.height.toLocaleString("en-US")}</span>
          <b>
            {r.tx.slice(0, 10)}…{r.tx.slice(-8)} ↗
          </b>
        </a>
      ))}
      {pending && (
        <p role="status">Showing the last saved sample. Update pending.</p>
      )}
      {!compact && limit < rows.length && (
        <button onClick={() => setLimit((x) => x + 10)}>
          Show older transactions ↓
        </button>
      )}
    </section>
  );
}
