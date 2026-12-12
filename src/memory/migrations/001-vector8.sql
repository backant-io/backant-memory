-- Fence: this engine stores embeddings as libSQL vector8 (int8).
-- Legacy vector32 blobs (byte length divisible by 4) are rewritten in
-- time-budgeted batches by the engine, not in this migration, so opening a
-- large store stays inside the prompt-hook deadline.
INSERT INTO memory_meta (key, value) VALUES ('embed_codec', 'vector8')
ON CONFLICT(key) DO UPDATE SET value = excluded.value;
