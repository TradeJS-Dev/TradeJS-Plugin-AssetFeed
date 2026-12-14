# TradeJS-Plugin-AssetFeed

This repository owns the AssetFeed data provider and its versioned projections.

- Keep HTTP access inside collection through the host's `CollectorIO`. Importing the package and replaying archived data must work offline.
- Version changes to mapping, parsing and projection semantics. Start with observe mode. Keep reconstructions diagnostic and verify access and storage rights before collecting. Keep trading decisions and order handling in the host.
- Keep TradeJS packages in `peerDependencies` and `devDependencies` with matching ranges. Use public package exports.
- Use Node.js 24 and Yarn 4. Run `yarn checks` before committing. For host changes also run the PostgreSQL integration test as described in the README.
- Use the shared workflows from TradeJS-Workflows for CI and npm releases. Keep secrets and generated files out of Git.
