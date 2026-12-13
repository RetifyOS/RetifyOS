# Robinhood Chain · read-only

This extension adds a read tool to RetifyOS and a Networks screen to Control. It is independent of the Solana cluster, trading guards and signer. It never asks for keys, connects a wallet or submits a transaction. It has no access to a brokerage account.

## Start locally

Use Node.js 22.13 or newer. The example runs a local server with a fresh temporary data directory. Keep the terminal private and use the printed token to sign into the console.

```sh
npm ci
npm run build
npm run dashboard:build
export DATA_DIR="$(mktemp -d)"
export NETWORK=testnet EXECUTION_MODE=read-only
export ROBINHOOD_NETWORK=testnet
export API_SCOPES=agent:read,tool:read,tool:invoke
export API_BEARER_TOKEN="$(node -p 'require("crypto").randomBytes(32).toString("hex")')"
echo "$API_BEARER_TOKEN"
npm start
```

Open the local console at http://127.0.0.1:8787/ with the default host and port. Choose Networks, Testnet and Check network. Set ROBINHOOD_NETWORK to mainnet and restart to inspect mainnet. The server binds a single network at startup. Set it to off (default) to unmount the tool. The separate NETWORK setting continues to select Solana. Existing agents can call market.robinhood when their model and market-data capability are configured. No new model is included.

## Public data

The [official connection settings](https://docs.robinhood.com/chain/add-network-to-wallet/) specify mainnet 4663 and testnet 46630. Both use ETH. Every lookup checks eth_chainId. The public site build sends public addresses and hashes directly to the selected RPC only after a lookup. The local production build uses the authenticated same-origin control endpoint, which checks the configured network. Public RPCs can see submitted data and may throttle requests.

Choose a lookup and optionally enable refresh every 30 seconds while visible. Monitoring ends on navigation, error or input change. To use the authenticated agent API, send a JSON POST to /v1/tools/market.robinhood/invoke with your local Bearer token and tool:invoke scope. Examples follow.

```json
{"kind":"chain"}
```
```json
{"kind":"wallet","address":"0x0000000000000000000000000000000000000000"}
```

For token use kind token with a public contract address. For transaction use kind transaction and hash with a 32-byte transaction hash. GET /v1/tools lists the registered schema. The console calls POST /api/robinhood with network and query fields and needs agent:read and tool:invoke. Decimal strings preserve wei precision.

The wallet view reports native ETH only. Token checks inspect code and try totalSupply(), decimals() and owner(). These can fail or be misleading. They cannot detect all proxies, transfer restrictions, privilege paths or scams. A missing receipt may be pending or unknown. Block confirmations are not a finality guarantee. No live swaps, bridging, signing or payment processing are included.

## Verification

Run npm test -- tests/robinhood.test.ts after building. Run npm run lint and npm --prefix web run typecheck. The 11 new tests cover malformed inputs, chain mismatch, amounts, ownership, receipts, auth and API routing. The full suite needs a host that allows local Unix sockets.
