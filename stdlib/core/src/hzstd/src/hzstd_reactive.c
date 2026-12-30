
#include "../include/hzstd_reactive.h"
#include "../include/hzstd_memory.h"
#include "../include/hzstd_runtime.h"
#include "../hzstd_types.h"

#include <stddef.h>
#include <string.h>

// The tracking state is the running task's (hzstd_reactive_task_state_t, C377):
// a recovered panic restores it (hzstd_reactive_restore_state), and two tasks on
// one thread never see each other's. `evaluating` is the computed whose body is
// running, innermost first along eval_parent; unlike `current_computed`,
// pausing tracking does not hide it.
static inline hzstd_reactive_task_state_t* tracking(hzstd_context_t* ctx) { return &ctx->task->reactive; }

struct hzstd_watch_t {
  hzstd_computed_node_t* node;
  // The list this watcher is linked into, NULL while in none: its queue, or one
  // of its thread's two (watch_spawn, watch_deferred).
  hzstd_watch_list_t* linked;
  hzstd_watch_t* prev;
  hzstd_watch_t* next;
  // Its queue; NULL for a spawn watcher.
  hzstd_watch_list_t* queue;
  // The thread it belongs to, and what a spawn watcher's job task starts with.
  hzstd_event_registration_t registration;
  // A spawn watcher's job; NULL for a queue watcher.
  hzstd_computed_entry_t job;
  void* thunk;
  // What hzstd_watch_queue_pop returns for a queue watcher.
  void* item;
  // A job is owed to a trigger and has not begun.
  bool owed;
  // A spawn watcher's job is running: the next one waits for its end.
  bool running;
  bool paused;
};

static void hzstd_watch_link(hzstd_watch_list_t* list, hzstd_watch_t* w)
{
  if (w->linked != NULL) {
    hzstd_trap_ccstr("Internal Runtime Error: a watcher was added to a list while it is in one");
  }
  w->linked = list;
  w->prev = list->tail;
  w->next = NULL;
  if (list->tail != NULL) {
    list->tail->next = w;
  }
  else {
    list->head = w;
  }
  list->tail = w;
}

static void hzstd_watch_unlink(hzstd_watch_t* w)
{
  hzstd_watch_list_t* list = w->linked;
  if (w->prev != NULL) {
    w->prev->next = w->next;
  }
  else {
    list->head = w->next;
  }
  if (w->next != NULL) {
    w->next->prev = w->prev;
  }
  else {
    list->tail = w->prev;
  }
  w->linked = NULL;
  w->prev = NULL;
  w->next = NULL;
}

// Whether a trigger of this watcher would give it a job it does not have yet.
static bool hzstd_watch_takes_trigger(hzstd_thread_t* thread, const hzstd_computed_node_t* node)
{
  const hzstd_watch_t* w = node->watch;
  if (w->owed || w->paused || node->stopped) {
    return false;
  }
  if (w->registration.thread != thread) {
    hzstd_trap_ccstr("Internal Runtime Error: a watcher was triggered on a thread other than its own");
  }
  return true;
}

// Gives a watcher its job: the one step of a marking walk, a resume and a
// deferred trigger. Runs inside the walk, so it allocates nothing and never
// panics.
static void hzstd_watch_trigger(hzstd_thread_t* thread, hzstd_computed_node_t* node)
{
  if (!hzstd_watch_takes_trigger(thread, node)) {
    return;
  }
  hzstd_watch_t* w = node->watch;
  w->owed = true;
  if (w->queue != NULL) {
    hzstd_watch_link(w->queue, w);
  }
  else if (!w->running) {
    hzstd_watch_link(&thread->watch_spawn, w);
  }
}

// TODO: The dirty marking system is deeply recursive.
// On very large reactive graphs, marking dirty may lead to a stack overflow
// This should be fixed in the future by doing it linearly but that is complex
static int has_dependency(hzstd_node_t* src, hzstd_computed_node_t* dst)
{
  hzstd_dep_edge_t* e = src->dependents;
  while (e) {
    if (e->node == &dst->base) {
      return 1;
    }
    e = e->next;
  }
  return 0;
}

static void register_dependency(hzstd_node_t* src, hzstd_computed_node_t* dst)
{
  if (has_dependency(src, dst)) {
    return;
  }

  // Both records are owned by `dst`: they only ever sit in lists that
  // dst's own clear_dependencies() unlinks, so recycling them per computed
  // is safe.
  hzstd_dep_edge_t* edge = dst->free_edges;
  if (edge) {
    dst->free_edges = edge->next;
  } else {
    edge = hzstd_heap_allocate(sizeof(*edge), "hzstd_dep_edge_t");
  }
  edge->node = (hzstd_node_t*)dst;
  edge->next = src->dependents;
  src->dependents = edge;

  hzstd_cell_dep_t* dep = dst->free_deps;
  if (dep) {
    dst->free_deps = dep->next;
  } else {
    dep = hzstd_heap_allocate(sizeof(*dep), "hzstd_cell_dep_t");
  }
  dep->node = src;
  dep->next = dst->deps;
  dst->deps = dep;
}

hzstd_computed_node_t* hzstd_computed_create(hzstd_computed_entry_t entry, void* thunk)
{
  hzstd_computed_node_t* c = hzstd_heap_allocate(sizeof(*c), "hzstd_computed_node_t");
  c->base.dependents = NULL;
  c->dirty = 1;
  c->cached = NULL;
  c->cached_size = 0;
  c->entry = entry;
  c->thunk = thunk;
  c->watch = NULL;
  c->stopped = 0;
  c->eval_parent = NULL;
  c->deps = NULL;
  c->free_deps = NULL;
  c->free_edges = NULL;
  return c;
}

static void clear_dependencies(hzstd_computed_node_t* comp)
{
  hzstd_cell_dep_t* dep = comp->deps;

  while (dep) {
    hzstd_node_t* node = dep->node;

    hzstd_dep_edge_t** p = &node->dependents;

    while (*p && (*p)->node != &comp->base) {
      p = &(*p)->next;
    }

    if (*p) {
      hzstd_dep_edge_t* edge = *p;
      *p = edge->next;
      edge->node = NULL;
      edge->next = comp->free_edges;
      comp->free_edges = edge;
    }

    hzstd_cell_dep_t* next = dep->next;
    dep->node = NULL;
    dep->next = comp->free_deps;
    comp->free_deps = dep;
    dep = next;
  }

  comp->deps = NULL;
}

void* hzstd_computed_result_slot(hzstd_context_t* ctx, size_t size)
{
  hzstd_computed_node_t* comp = tracking(ctx)->current_computed;
  if (comp && comp->cached && comp->cached_size == size) {
    return comp->cached;
  }
  void* slot = hzstd_heap_allocate(size, NULL);
  if (comp) {
    comp->cached_size = size;
  }
  return slot;
}

void* hzstd_computed_read(hzstd_context_t *ctx, hzstd_computed_node_t* c)
{
  hzstd_computed_node_t* current = tracking(ctx)->current_computed;
  if (current) {
    register_dependency(&c->base, current);
  }
  return hzstd_computed_get(ctx, c);
}

// Runs the computed's body under the reader's context (valid for this call only).
void* hzstd_computed_get(hzstd_context_t *ctx, hzstd_computed_node_t* comp)
{
  if (!comp->dirty || comp->stopped) {
    return comp->cached;
  }

  clear_dependencies(comp);

  hzstd_reactive_task_state_t* rs = tracking(ctx);
  hzstd_computed_node_t* prev = rs->current_computed;
  rs->current_computed = comp;
  comp->eval_parent = rs->evaluating;
  rs->evaluating = comp;
  // The outermost evaluation closes sys.yieldAfter's gate: a suspension point
  // panics in a computed (C539), also one that would not have yielded.
  if (comp->eval_parent == NULL) {
    hzstd_yield_gate_refresh(ctx);
  }

  comp->dirty = 0;
  comp->cached = comp->entry(ctx, comp->thunk);

  // The body ran under ctx, so its task is still this one.
  rs->evaluating = comp->eval_parent;
  rs->current_computed = prev;
  if (rs->evaluating == NULL) {
    hzstd_yield_gate_refresh(ctx);
  }

  return comp->cached;
}

// Where a cell's value slot starts inside the cell's block: right behind the
// header, aligned for any value type.
#define HZSTD_REACTIVE_CELL_SLOT_OFFSET                                                                                \
  ((sizeof(hzstd_reactive_cell_t) + _Alignof(max_align_t) - 1) / _Alignof(max_align_t) * _Alignof(max_align_t))

hzstd_reactive_cell_t* hzstd_reactive_cell_create(const void* initial, size_t size)
{
  hzstd_reactive_cell_t* cell = hzstd_heap_allocate(HZSTD_REACTIVE_CELL_SLOT_OFFSET + size, "hzstd_reactive_cell_t");

  cell->value = (char*)cell + HZSTD_REACTIVE_CELL_SLOT_OFFSET;
  memcpy(cell->value, initial, size);
  cell->base.dependents = NULL;

  return cell;
}

// Whether `node` is one of the computeds whose bodies run right now, from the
// innermost one `evaluating` outwards.
static bool is_evaluating(const hzstd_computed_node_t* evaluating, const hzstd_computed_node_t* node)
{
  while (evaluating != NULL) {
    if (evaluating == node) {
      return true;
    }
    evaluating = evaluating->eval_parent;
  }
  return false;
}

// Marks everything that depends on `node` and triggers the watchers among it.
// A write passes no `evaluating`; a panic restore passes the chain of running
// evaluations, whose watchers wait for the next write (see
// hzstd_reactive_restore_state in the header).
static void mark_dirty(hzstd_thread_t* thread, hzstd_node_t* node, const hzstd_computed_node_t* evaluating)
{
  hzstd_dep_edge_t* edge = node->dependents;

  while (edge) {
    hzstd_computed_node_t* comp = (hzstd_computed_node_t*)edge->node;

    if (!comp->dirty) {
      comp->dirty = 1;
      if (comp->watch) {
        if (!is_evaluating(evaluating, comp)) {
          hzstd_watch_trigger(thread, comp);
        }
        else if (hzstd_watch_takes_trigger(thread, comp)) {
          comp->watch->owed = true;
          hzstd_watch_link(&thread->watch_deferred, comp->watch);
        }
      }
      mark_dirty(thread, &comp->base, evaluating);
    }

    edge = edge->next;
  }
}

static hzstd_none_t hzstd_watch_job(hzstd_context_t* ctx, void* arg)
{
  hzstd_computed_node_t* node = arg;
  hzstd_watch_t* w = node->watch;
  w->owed = false;
  hzstd_watch_run_begin(node);
  w->job(ctx, w->thunk);
  hzstd_watch_run_end(ctx, node);
  return (hzstd_none_t) { 0 };
}

void hzstd_watch_spawn_pending(hzstd_thread_t* thread)
{
  while (thread->watch_spawn.head != NULL) {
    hzstd_watch_t* w = thread->watch_spawn.head;
    // Unlinked only once the task exists: an allocation limit panics in here,
    // and the watcher is then still pending.
    hzstd_event_spawn(&w->registration, hzstd_watch_job, w->node, false);
    hzstd_watch_unlink(w);
  }
}

static void hzstd_watch_drop(hzstd_watch_list_t* list)
{
  while (list->head != NULL) {
    hzstd_watch_t* w = list->head;
    hzstd_watch_unlink(w);
    w->owed = false;
  }
}

void hzstd_watch_drop_pending(hzstd_thread_t* thread)
{
  hzstd_watch_drop(&thread->watch_spawn);
  hzstd_watch_drop(&thread->watch_deferred);
}

static hzstd_watch_t* hzstd_watch_new(hzstd_context_t* ctx, hzstd_computed_node_t* node)
{
  if (node->watch != NULL) {
    hzstd_panic("Internal Runtime Error: a computed was made a watcher twice");
  }
  hzstd_watch_t* w = hzstd_heap_allocate(sizeof(*w), "hzstd_watch_t");
  w->node = node;
  hzstd_event_registration_init(&w->registration, ctx, hzstd_task_priority(ctx));
  node->watch = w;
  return w;
}

void hzstd_watch_by_spawn(hzstd_context_t* ctx, hzstd_computed_node_t* node, hzstd_computed_entry_t job, void* thunk)
{
  hzstd_watch_t* w = hzstd_watch_new(ctx, node);
  w->job = job;
  w->thunk = thunk;
}

hzstd_watch_list_t* hzstd_watch_queue_new(void)
{
  return hzstd_heap_allocate(sizeof(hzstd_watch_list_t), "hzstd_watch_list_t");
}

void hzstd_watch_by_queue(hzstd_context_t* ctx, hzstd_computed_node_t* node, hzstd_watch_list_t* queue, void* item)
{
  hzstd_watch_t* w = hzstd_watch_new(ctx, node);
  w->queue = queue;
  w->item = item;
}

void* hzstd_watch_queue_pop(hzstd_watch_list_t* queue)
{
  hzstd_watch_t* w = queue->head;
  if (w == NULL) {
    return NULL;
  }
  hzstd_watch_unlink(w);
  w->owed = false;
  return w->item;
}

void hzstd_watch_pause(hzstd_computed_node_t* node)
{
  hzstd_watch_t* w = node->watch;
  w->paused = true;
  if (w->linked != NULL) {
    hzstd_watch_unlink(w);
    w->owed = false;
  }
}

void hzstd_watch_resume(hzstd_context_t* ctx, hzstd_computed_node_t* node)
{
  hzstd_watch_t* w = node->watch;
  if (!w->paused) {
    return;
  }
  w->paused = false;
  if (node->dirty) {
    hzstd_watch_trigger(ctx->thread, node);
    hzstd_watch_spawn_pending(ctx->thread);
  }
}

int hzstd_watch_is_paused(hzstd_computed_node_t* node) { return node->watch->paused; }

void hzstd_watch_run_begin(hzstd_computed_node_t* node) { node->watch->running = true; }

void hzstd_watch_run_end(hzstd_context_t* ctx, hzstd_computed_node_t* node)
{
  hzstd_watch_t* w = node->watch;
  w->running = false;
  // Owed and in no list: a write reached it while the job ran.
  if (!w->owed || w->linked != NULL) {
    return;
  }
  if (w->paused || node->stopped) {
    w->owed = false;
    return;
  }
  hzstd_watch_link(&ctx->thread->watch_spawn, w);
  hzstd_watch_spawn_pending(ctx->thread);
}

void* hzstd_reactive_cell_read(hzstd_context_t* ctx, hzstd_reactive_cell_t* cell)
{
  hzstd_computed_node_t* current = tracking(ctx)->current_computed;
  if (current) {
    register_dependency(&cell->base, current);
  }
  return cell->value;
}

void hzstd_reactive_cell_write(hzstd_context_t *ctx, hzstd_reactive_cell_t* cell)
{
  hzstd_thread_t* thread = ctx->thread;
  while (thread->watch_deferred.head != NULL) {
    hzstd_watch_t* w = thread->watch_deferred.head;
    hzstd_watch_unlink(w);
    w->owed = false;
    hzstd_watch_trigger(thread, w->node);
  }
  mark_dirty(thread, &cell->base, NULL);
  hzstd_watch_spawn_pending(thread);
}

int hzstd_computed_is_dirty(hzstd_computed_node_t* c) { return c->dirty; }

void hzstd_computed_stop(hzstd_computed_node_t* c)
{
  clear_dependencies(c);
  c->stopped = 1;
  if (c->watch != NULL) {
    if (c->watch->linked != NULL) {
      hzstd_watch_unlink(c->watch);
    }
    c->watch->owed = false;
  }
}

hzstd_computed_node_t* hzstd_reactive_pause_tracking(hzstd_context_t* ctx)
{
  hzstd_reactive_task_state_t* rs = tracking(ctx);
  hzstd_computed_node_t* prev = rs->current_computed;
  rs->current_computed = NULL;
  return prev;
}

void hzstd_reactive_resume_tracking(hzstd_context_t* ctx, hzstd_computed_node_t* prev)
{
  tracking(ctx)->current_computed = prev;
}

void* hzstd_reactive_active_watcher(hzstd_context_t* ctx) { return tracking(ctx)->active_watcher; }

void hzstd_reactive_set_active_watcher(hzstd_context_t* ctx, void* watcher)
{
  tracking(ctx)->active_watcher = watcher;
}

void hzstd_reactive_save_state(hzstd_context_t* ctx, hzstd_reactive_state_t* state)
{
  hzstd_reactive_task_state_t* rs = tracking(ctx);
  state->current = rs->current_computed;
  state->evaluating = rs->evaluating;
  state->active_watcher = rs->active_watcher;
}

void hzstd_reactive_restore_state(hzstd_context_t* ctx, const hzstd_reactive_state_t* state)
{
  hzstd_reactive_task_state_t* rs = tracking(ctx);
  // Every evaluation the panic cut short: its result is unknown and its
  // dependencies only half recorded, so it is dirty again. Its dependents
  // are marked too, as if it had been written -- a dirty node with a clean
  // dependent would stop every later write from reaching that dependent.
  hzstd_computed_node_t* running = rs->evaluating;
  hzstd_computed_node_t* comp = running;
  while (comp && comp != state->evaluating) {
    comp->dirty = 1;
    mark_dirty(ctx->thread, &comp->base, running);
    comp = comp->eval_parent;
  }
  rs->evaluating = state->evaluating;
  rs->current_computed = state->current;
  // A panic out of a watcher's callback skipped putting the previous active
  // watcher back.
  rs->active_watcher = state->active_watcher;
}

void hzstd_slot_write(void* slot, void* src, size_t size) { memcpy(slot, src, size); }

void hzstd_slot_read(void* dst, void* slot, size_t size) { memcpy(dst, slot, size); }
