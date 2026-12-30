# json.CacheFile: what makes a change count as unwritten

`json.CacheFile` knows that `data` changed only through one computed, `_serialized`, whose fields are its dependencies: a run that reads no field loses them all, and nothing is saved any more.

Verified 2026-12-30 against 1f69f7d8 plus the uncommitted stage 6 part 1 (branch async-stage6), `stdlib/core/src/json.hz`.

- `_serialized` is `rx.computed(() => json.stringify(cache.data))`. Reading every field cell is what subscribes it; a deep-reactive field write marks no parent cell. It only serializes: writing suspends, and a computed cannot.
- `flush()` returns at once while `_state.inSync && !rx.isDirty(_serialized)`: no lock, no allocation. Else `_write` runs in a lock region of `_mutex`: it takes the text, then writes, so a change made while the write is suspended dirties `_serialized` again and the next flush writes it.
- `_reload` (a watch event that is another program's write) reads `_serialized` after `rx.assign`, so what was just read does not count as a change.
- A failed write leaves `_serialized` clean: it is tried again only after the next change. The panic (`panicOnFailure`) is raised after the lock region; inside, it would poison the mutex and nothing could be saved again.

History: until 2026-11-04 the file was written inside that computed, and a "do not write now" flag was checked before serializing. The run on the cache's own watch event read no field, dropped every dependency, and the cache stopped saving after its first write in every `app.App` program. `dirty=0` after a write means the dependency edge is gone, not that the write failed; inspect `hzstd_computed_node_t` (`stdlib/core/src/hzstd/src/hzstd_reactive.c`, `deps`).

Tests: `testsuite/src/cases_cache_file.hz` drives the frame loop by hand (`flush`, `time.sleep(0.15)`, `fs.pollEvents()`). Reloading: [[cachefile-reload-swaps-field-cells]].
