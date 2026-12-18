# Vendored DSH config schema

This directory carries the DSH config-schema runtime so the plugin's `Config`
can be loaded from source checkouts and the offline Windows/Linux packages
without adding another runtime dependency to the profile.

- `schemastery.mjs` — `@deepseek-ai/schemastery@3.20.1` (MIT), with only the
  `@deepseek-ai/cosmokit` import rewritten to the sibling vendored file.
- `cosmokit.mjs` — `@deepseek-ai/cosmokit@1.10.1` (MIT).
- License texts are kept beside the copies as `*.LICENSE`.
