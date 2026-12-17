# Suspending on Page Faults

Idea, not designed or scheduled (discussion 2026-12-08). Kept for later expansion.

## Problem

- Machines page heavily (RAM is expensive, apps keep growing).
- One read of a swapped-out page blocks the thread in the kernel until the page is back:
  the thread, often the whole app, stalls for up to seconds.
- Often the data was not needed right now; loading it slowly would have been fine.
- Goal: the memory an app needs every frame stays resident; a fault on other data suspends
  only the touching task, like a network call, and the thread runs other tasks meanwhile.

## What the kernel offers (Linux)

- No async page fault for user space: a fault on a page the kernel swapped out blocks
  inside the kernel; user space never regains control in that thread.
- KVM's async page faults do exactly this for guests (the guest schedules another task
  while the host brings the page in): precedent for the concept.
- `userfaultfd` with `UFFD_FEATURE_SIGBUS`: a fault on a registered range raises SIGBUS
  instead of blocking. Fires only for missing pages (`pte_none`), not for kernel swap
  entries, so Haze must page such ranges itself: evict with `MADV_DONTNEED`, keep the data
  in its own store, refill with `UFFDIO_COPY`.
- `mincore()`: cheap residency check per page.
- `madvise(MADV_POPULATE_READ)` / `MADV_WILLNEED`, or io_uring: bring pages in from
  another thread.
- `mlock` / `mlock2(MLOCK_ONFAULT)`: pin memory so it is never swapped.

## Mechanism 1: catch the fault and suspend

- SIGBUS handler switches from the signal context to the scheduler stack, starts the
  refill asynchronously, runs other tasks; when the page is in, switch back into the
  signal frame and the faulting instruction re-executes.
- Locks are no issue in Haze code (user, 2026-12-08): anything can suspend already, and
  Haze mutexes suspend, so another task waiting on the same mutex suspends too.
- Plain C mutexes block the thread instead (malloc, foreign C): a task suspended inside
  them could block the thread's other tasks. Mitigation (user's idea): explicit regions
  where suspending on a fault is allowed; Haze code and Haze-approved stdlib C are inside,
  any call out to unapproved C (e.g. plain malloc) leaves it, and a fault there blocks
  as today.
- Best effort by design: perfect suspension on every fault is impossible anyway.

## Mechanism 2: explicit cold memory

- A cold region: access is a suspension point. Check `mincore()`; resident: proceed; not
  resident: fetch on a worker / io_uring, suspend, resume when in.
- No signal tricks. Gap: eviction between check and access stalls once; rare, harmless.
- User's doubt: a plain opt-in cold type for app code would rarely be used.

## Memory classes (the part the user finds most valuable)

Control over what may swap, per region:

- **Core, never swapped**: what every frame needs (pinned with `mlock`).
- **Default**: neither core nor cold; the kernel does what it wants.
- **Cold, swapping explicitly allowed**: data not actively needed; access suspends when
  not resident.

Example, haze-notes: the focused document and the per-frame UI state are core; documents in
other, unfocused tabs are cold. The app keeps running every frame under memory pressure,
and switching to a cold tab only suspends that load.

## Not covered

- Whole-machine freezes come from kernel reclaim thrashing; no app-side mechanism fixes
  those. Faster swap (zram) shortens every page-in from milliseconds to microseconds.
- Code pages, stacks and runtime structures fault outside any region; only pinning helps
  there.
