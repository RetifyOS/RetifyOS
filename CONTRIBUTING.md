# Contributing

Start with [the architecture](docs/ARCHITECTURE.md). Keep each change focused and include regression tests. Use Node 22.13+ or 24 and npm. Run these commands at the repository root.

```sh
npm ci
npm run build
npm run dashboard:build
npm --prefix web run typecheck
npm run lint
NETWORK=testnet npm test
```

The signer integration tests require local Unix socket support. Use mocked providers and temporary databases. Keep secrets, wallet material, data directories and generated builds out of Git.

For network changes, test invalid input, chain mismatch, unavailable providers and capability checks. Run the focused suite with `npm test -- tests/robinhood.test.ts`. Describe what you tested and identify anything you could not verify. Follow [the security policy](SECURITY.md) for sensitive findings.
