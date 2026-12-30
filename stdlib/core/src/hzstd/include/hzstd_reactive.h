
#ifndef HZSTD_REACTIVE_H
#define HZSTD_REACTIVE_H

#include "../hzstd_types.h"

// hzstd_computed_entry_t, hzstd_dep_edge_t, hzstd_node_t, hzstd_cell_dep_t,
// hzstd_reactive_cell_t, hzstd_computed_node_t are defined in hzstd_types.h.
//
// Evaluating a computed runs Haze code, under the context of the reader that
// asked for it (see hzstd_computed_entry_t). A write runs no Haze code at all:
// it marks what depends on the cell, and a watcher it reaches is queued or gets
// a task of its own (see "Watchers" below).
//
// Everything in this file operates on a single hzstd_reactive_cell_t — the
// representation behind both rx.reactive<T>() and rx.shallowReactive<T>()
// for every T that is NOT a dynamic array. It holds exactly one opaque value
// slot and notifies its own direct dependents on write; it knows nothing
// about arrays. A dynamic array (shallow OR deep) that needs its own
// mutation methods (push/pop/length/subscript) uses the distinct
// hzstd_reactive_array_t representation in hzstd_reactive_array.h instead —
// the two are not interchangeable, and passing one where the other is
// expected is a silent pointer-layout mismatch, not a type error a human
// will spot. Hence the "_cell" suffix on every function/macro here: it is
// there so the mismatch shows up as a compiler warning (incompatible
// pointer types) instead of a segfault three calls deep in has_dependency.
//
// The value slot is part of the cell's own allocation, right behind the
// header (one GC block per cell), and `value` points at it for the cell's
// whole life: a write copies the new value into that slot and then notifies
// (hzstd_reactive_cell_write), it never swaps the slot.

void* hzstd_reactive_cell_read(hzstd_context_t* ctx, hzstd_reactive_cell_t* cell);
// Marks the cell's dependents dirty after its slot was written and triggers the
// watchers among them. Runs no Haze code. It can panic only after the marking,
// while it makes a spawn watcher's task (an allocation limit): that watcher and
// the ones behind it stay pending and are spawned by the thread's next write or
// scheduler turn.
void hzstd_reactive_cell_write(hzstd_context_t *ctx, hzstd_reactive_cell_t* cell);
// One allocation: the cell with its slot, holding a copy of the `size`
// bytes at `initial`.
hzstd_reactive_cell_t* hzstd_reactive_cell_create(const void* initial, size_t size);

hzstd_computed_node_t* hzstd_computed_create(hzstd_computed_entry_t entry, void* thunk);
void* hzstd_computed_read(hzstd_context_t *ctx, hzstd_computed_node_t* c);
void* hzstd_computed_get(hzstd_context_t *ctx, hzstd_computed_node_t* comp);

int hzstd_computed_is_dirty(hzstd_computed_node_t* c);
// Unsubscribes the node from everything it depends on and freezes it: it is
// never re-run and never re-registers. A watcher's node also leaves the list it
// waits in.
void hzstd_computed_stop(hzstd_computed_node_t* c);

// ── Watchers (rx.watchBySpawn, rx.watchByQueue) ─────────────────────────────
//
// A watcher is a computed node whose dirtiness someone waits for. The graph
// stays pull-based: a write only marks. The marking that turns a watcher's node
// from clean to dirty triggers the watcher, once, until its job begins (it is
// "owed" one job until then, so any number of writes give one job). Triggering
// allocates nothing and runs no Haze code: a queue watcher is linked at the end
// of its queue, a spawn watcher into its thread's list of jobs to spawn, which
// the write empties after the marking.
//
// Everything here belongs to the thread of the registering task, as the
// reactive values do.

// Makes `node` a spawn watcher: each trigger gives a task of its own on this
// thread, with a copy of the settings of `ctx` as they are now and its task's
// priority, which calls job(its context, thunk).
void hzstd_watch_by_spawn(hzstd_context_t* ctx, hzstd_computed_node_t* node, hzstd_computed_entry_t job, void* thunk);
// An empty queue for queue watchers, in GC memory.
hzstd_watch_list_t* hzstd_watch_queue_new(void);
// Makes `node` a queue watcher: each trigger links it at the end of `queue`,
// and hzstd_watch_queue_pop returns `item` for it.
void hzstd_watch_by_queue(hzstd_context_t* ctx, hzstd_computed_node_t* node, hzstd_watch_list_t* queue, void* item);
// Takes the oldest watcher out of the queue and returns its item, NULL if the
// queue is empty. The watcher's job begins with this: the next write that
// reaches it, once its node was evaluated again, queues it again.
void* hzstd_watch_queue_pop(hzstd_watch_list_t* queue);
// A paused watcher is not triggered and leaves the list it waits in.
void hzstd_watch_pause(hzstd_computed_node_t* node);
// Ends a pause and triggers the watcher if its node is dirty. No-op on one that
// is not paused.
void hzstd_watch_resume(hzstd_context_t* ctx, hzstd_computed_node_t* node);
int hzstd_watch_is_paused(hzstd_computed_node_t* node);
// Around a spawn watcher's job that the caller runs itself (the `immediate` one,
// inside the registering call): while it runs, a write gets no task for the
// watcher; the end makes it, so two jobs of one watcher never overlap. A panic
// between the two leaves the watcher without further tasks.
void hzstd_watch_run_begin(hzstd_computed_node_t* node);
void hzstd_watch_run_end(hzstd_context_t* ctx, hzstd_computed_node_t* node);
// Spawns the task of every spawn watcher in the thread's pending list. Only the
// thread itself calls it. A watcher leaves the list once its task exists.
void hzstd_watch_spawn_pending(hzstd_thread_t* thread);
// At the end of a thread's loop: the watchers still waiting for a job task or
// for the next write leave their lists. Their jobs never run.
void hzstd_watch_drop_pending(hzstd_thread_t* thread);

// Suspends dependency tracking for the calling code: reads in between
// register with no computed at all. Returns the tracking context to hand
// back to hzstd_reactive_resume_tracking.
hzstd_computed_node_t* hzstd_reactive_pause_tracking(hzstd_context_t* ctx);
void hzstd_reactive_resume_tracking(hzstd_context_t* ctx, hzstd_computed_node_t* prev);

// rx's active watcher (reactive.hz), the running task's (TL-7).
void* hzstd_reactive_active_watcher(hzstd_context_t* ctx);
void hzstd_reactive_set_active_watcher(hzstd_context_t* ctx, void* watcher);

// The panic machinery's side of the core (see hzstd_reactive_state_t): every
// recovery frame saves the state when it is pushed, and its recovery path
// restores it before any recovering code runs. Restoring marks the computeds
// whose evaluation the panic cut short, so it triggers watchers like a write:
// it allocates nothing, and a spawn watcher's task is made by the thread's next
// write or scheduler turn. A watcher marked while its own getter runs is
// triggered by the thread's next write instead: it would recover the same panic
// again right away, forever.
void hzstd_reactive_save_state(hzstd_context_t* ctx, hzstd_reactive_state_t* state);
void hzstd_reactive_restore_state(hzstd_context_t* ctx, const hzstd_reactive_state_t* state);

// The slot a computed's wrapper should write its result into: the node's
// existing cached slot when it is being re-run (same size every time), a
// fresh one only on the first run or outside any computed.
void* hzstd_computed_result_slot(hzstd_context_t* ctx, size_t size);
void hzstd_slot_write(void* slot, void* src, size_t size);
void hzstd_slot_read(void* dst, void* slot, size_t size);

#define HZSTD_REACTIVE_CELL_READ(ctx, value_T, __reactive_value)                                                       \
  ({                                                                                                                   \
    value_T __tmp_result = { 0 };                                                                                      \
    void* __slot = hzstd_reactive_cell_read((ctx), __reactive_value);                                                  \
    hzstd_slot_read(&__tmp_result, __slot, sizeof(value_T));                                                           \
    __tmp_result;                                                                                                      \
  })

#define HZSTD_REACTIVE_CELL_WRITE(ctx, reactive_T, value_T, reactive_value, value)                                     \
  ({                                                                                                                   \
    reactive_T __tmp_reactive = reactive_value;                                                                        \
    value_T __tmp_value = value;                                                                                       \
    void* __slot = hzstd_reactive_cell_read((ctx), __tmp_reactive);                                                    \
    hzstd_slot_write(__slot, &__tmp_value, sizeof(__tmp_value));                                                       \
    hzstd_reactive_cell_write(ctx, __tmp_reactive);                                                                    \
    __tmp_reactive;                                                                                                    \
  })

#define HZSTD_REACTIVE_CELL_CREATE(reactive_T, value_T, value)                                                         \
  ({                                                                                                                   \
    value_T __value = value;                                                                                          \
    reactive_T __result = { 0 };                                                                                       \
    __result = hzstd_reactive_cell_create(&__value, sizeof(value_T));                                                  \
    __result;                                                                                                          \
  })

#endif // HZSTD_REACTIVE_H
