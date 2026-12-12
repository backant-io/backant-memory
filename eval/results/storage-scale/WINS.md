# storage-scale wins

- 2026-12-12 r1: vector8 embeddings. 100k-row file 580MB → 294MB after vacuum; recall p95 472ms → 404ms (hook deadline 2500ms; one in-progress rewrite 983ms). Top-50 neighbors unchanged on the fixture. Token protocol not run (`XAI_API_KEY` unset) — not a token-ratio claim.
