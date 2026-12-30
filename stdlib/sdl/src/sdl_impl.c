#include <SDL3/SDL.h>
#include <SDL3/SDL_video.h>

/* For the clipboard bridge at the bottom of this file, which hands SDL's
   text to Haze as an owned str. */
#include <hzstd/hzstd_types.h>
#include <hzstd/include/hzstd_memory.h>
#include <hzstd/include/hzstd_string.h>
#include <hzstd/include/hzstd_text.h>

#define HAZE_SDL_SHOULD_CLOSE_PROPERTY "haze.should_close"
#define HAZE_SDL_GL_CONTEXT_PROPERTY "haze.gl_context"
#define HAZE_SDL_SIZE_CHANGED_PROPERTY "haze.size_changed"
#define HAZE_SDL_EVENT_USERDATA_PROPERTY "haze.event_userdata"
#define HAZE_SDL_WINDOW_REGIONS_PROPERTY "haze.window_regions"
#define HAZE_SDL_FIRST_FRAME_PROPERTY "haze.first_frame"
#define HAZE_SDL_FOCUS_REFUSED_PROPERTY "haze.focus_refused"

/* ---------- OS titlebar press ownership ----------

   SDL_SetWindowHitTest is enough for a real titlebar on some backends and not
   on others, and the difference is not cosmetic.

   On Windows a DRAGGABLE region is answered to WM_NCHITTEST as HTCAPTION, so
   the region genuinely IS a caption bar: the OS supplies dragging, snapping,
   Aero Shake, double-click to maximize and the window menu, and the press
   never reaches this process.

   Wayland has no such concept. xdg-shell offers only "start moving me",
   "start resizing me" and "show the window menu"; there is no way to tell the
   compositor that a rectangle is a titlebar. Every Wayland window that
   double-click-maximizes does it because whoever draws its titlebar --
   the compositor for server-side decorations, GTK or libdecor for client-side
   ones -- owns the pointer press and implements the gesture. SDL's hit test
   takes that press away (it calls xdg_toplevel_move and swallows the event,
   release included, which was measured, not assumed), leaving nobody to
   implement it.

   So on Wayland this module does what a toolkit does: it keeps the press,
   counts the clicks, and calls the protocol directly -- xdg_toplevel_move for
   a drag, maximize/restore for a double click, xdg_toplevel_show_window_menu
   for a right click. The move is still the compositor's, so snapping, tiling
   and edge gestures are unaffected; only the decision of WHICH gesture was
   made moves in here.

   xdg_toplevel_move needs a wl_seat and a serial from a real input event, and
   SDL exposes neither. Both are obtained by binding an ordinary second
   wl_seat from the wl_display SDL does expose: the compositor delivers
   pointer events to every wl_pointer a client creates, so the serials seen
   there are the same ones SDL sees, and are accepted for the grab.

   Everything here is Linux-only and additionally gated at runtime on the
   Wayland video driver being the active one; on X11, Windows and macOS the
   hit test keeps returning DRAGGABLE and the platform keeps doing the work. */

#if defined(__linux__) && !defined(__ANDROID__)
#define HAZE_SDL_WAYLAND 1
#endif

#ifdef HAZE_SDL_WAYLAND
#include <wayland-client.h>
#include <xdg-shell-client-protocol.h>
#include <xdg-shell-protocol.c>

static struct wl_seat *g_haze_wl_seat = NULL;
static struct wl_pointer *g_haze_wl_pointer = NULL;
/* Most recent serial from a real pointer event on our own seat. Refreshed on
   enter/leave/button; a grab request carrying a stale or zero serial is
   silently ignored by the compositor, which is why every one of those is
   captured rather than just presses. */
static uint32_t g_haze_wl_serial = 0;
static bool g_haze_wl_ready = false;

static void haze_wl_pointer_enter(void *data, struct wl_pointer *p,
                                  uint32_t serial, struct wl_surface *surface,
                                  wl_fixed_t x, wl_fixed_t y) {
  (void)data;
  (void)p;
  (void)surface;
  (void)x;
  (void)y;
  g_haze_wl_serial = serial;
}
static void haze_wl_pointer_leave(void *data, struct wl_pointer *p,
                                  uint32_t serial, struct wl_surface *surface) {
  (void)data;
  (void)p;
  (void)surface;
  g_haze_wl_serial = serial;
}
static void haze_wl_pointer_motion(void *data, struct wl_pointer *p,
                                   uint32_t time, wl_fixed_t x, wl_fixed_t y) {
  (void)data;
  (void)p;
  (void)time;
  (void)x;
  (void)y;
}
static void haze_wl_pointer_button(void *data, struct wl_pointer *p,
                                   uint32_t serial, uint32_t time,
                                   uint32_t button, uint32_t state) {
  (void)data;
  (void)p;
  (void)time;
  (void)button;
  if (state) {
    g_haze_wl_serial = serial;
  }
}
static void haze_wl_pointer_axis(void *data, struct wl_pointer *p,
                                 uint32_t time, uint32_t axis,
                                 wl_fixed_t value) {
  (void)data;
  (void)p;
  (void)time;
  (void)axis;
  (void)value;
}
static void haze_wl_pointer_frame(void *data, struct wl_pointer *p) {
  (void)data;
  (void)p;
}
static void haze_wl_pointer_axis_source(void *data, struct wl_pointer *p,
                                        uint32_t src) {
  (void)data;
  (void)p;
  (void)src;
}
static void haze_wl_pointer_axis_stop(void *data, struct wl_pointer *p,
                                      uint32_t time, uint32_t axis) {
  (void)data;
  (void)p;
  (void)time;
  (void)axis;
}
static void haze_wl_pointer_axis_discrete(void *data, struct wl_pointer *p,
                                          uint32_t axis, int32_t d) {
  (void)data;
  (void)p;
  (void)axis;
  (void)d;
}
/* Exactly the events of wl_pointer version 5, the highest the seat is bound
   at (haze_wl_registry_global): later versions' events (axis_value120 in 8,
   axis_relative_direction in 9) never come, and libwayland before 1.21 has
   no fields for them. */
static const struct wl_pointer_listener haze_wl_pointer_listener = {
    haze_wl_pointer_enter,
    haze_wl_pointer_leave,
    haze_wl_pointer_motion,
    haze_wl_pointer_button,
    haze_wl_pointer_axis,
    haze_wl_pointer_frame,
    haze_wl_pointer_axis_source,
    haze_wl_pointer_axis_stop,
    haze_wl_pointer_axis_discrete,
};

/* The same for touch, which SDL's hit test does not cover at all: its
   Wayland backend never asks the hit test about a finger, so a custom
   titlebar could not be dragged by touch. The finger's own grab needs the
   serial of THAT finger's touch down (a pointer serial is refused), so every
   down's serial is kept here by wl_touch id -- see
   haze_sdl_handle_titlebar_touch.

   Never cleared on up: SDL's events are only read after the whole batch has
   been dispatched, so a down and its up can both have gone through here
   before the down is looked at. A reused id simply overwrites its slot. */
static struct wl_touch *g_haze_wl_touch = NULL;
#define HAZE_WL_MAX_TOUCHES 16
static struct {
  int32_t id;
  uint32_t serial;
} g_haze_wl_touch_downs[HAZE_WL_MAX_TOUCHES];
static int g_haze_wl_touch_down_count = 0;

static void haze_wl_touch_down(void *data, struct wl_touch *t, uint32_t serial,
                               uint32_t time, struct wl_surface *surface,
                               int32_t id, wl_fixed_t x, wl_fixed_t y) {
  (void)data;
  (void)t;
  (void)time;
  (void)surface;
  (void)x;
  (void)y;
  for (int i = 0; i < g_haze_wl_touch_down_count; i++) {
    if (g_haze_wl_touch_downs[i].id == id) {
      g_haze_wl_touch_downs[i].serial = serial;
      return;
    }
  }
  int slot = g_haze_wl_touch_down_count < HAZE_WL_MAX_TOUCHES
                 ? g_haze_wl_touch_down_count++
                 : HAZE_WL_MAX_TOUCHES - 1;
  g_haze_wl_touch_downs[slot].id = id;
  g_haze_wl_touch_downs[slot].serial = serial;
}
static void haze_wl_touch_up(void *data, struct wl_touch *t, uint32_t serial,
                             uint32_t time, int32_t id) {
  (void)data;
  (void)t;
  (void)serial;
  (void)time;
  (void)id;
}
static void haze_wl_touch_motion(void *data, struct wl_touch *t, uint32_t time,
                                 int32_t id, wl_fixed_t x, wl_fixed_t y) {
  (void)data;
  (void)t;
  (void)time;
  (void)id;
  (void)x;
  (void)y;
}
static void haze_wl_touch_frame(void *data, struct wl_touch *t) {
  (void)data;
  (void)t;
}
static void haze_wl_touch_cancel(void *data, struct wl_touch *t) {
  (void)data;
  (void)t;
}
static void haze_wl_touch_shape(void *data, struct wl_touch *t, int32_t id,
                                wl_fixed_t major, wl_fixed_t minor) {
  (void)data;
  (void)t;
  (void)id;
  (void)major;
  (void)minor;
}
static void haze_wl_touch_orientation(void *data, struct wl_touch *t,
                                      int32_t id, wl_fixed_t orientation) {
  (void)data;
  (void)t;
  (void)id;
  (void)orientation;
}

static const struct wl_touch_listener haze_wl_touch_listener = {
    haze_wl_touch_down,  haze_wl_touch_up,    haze_wl_touch_motion,
    haze_wl_touch_frame, haze_wl_touch_cancel, haze_wl_touch_shape,
    haze_wl_touch_orientation,
};

/* The serial of wl_touch point `id`'s latest down, or 0 if none was seen. */
static uint32_t haze_wl_touch_serial(int32_t id) {
  for (int i = 0; i < g_haze_wl_touch_down_count; i++) {
    if (g_haze_wl_touch_downs[i].id == id) {
      return g_haze_wl_touch_downs[i].serial;
    }
  }
  return 0;
}

static void haze_wl_seat_capabilities(void *data, struct wl_seat *seat,
                                      uint32_t caps) {
  (void)data;
  if ((caps & WL_SEAT_CAPABILITY_POINTER) && !g_haze_wl_pointer) {
    g_haze_wl_pointer = wl_seat_get_pointer(seat);
    wl_pointer_add_listener(g_haze_wl_pointer, &haze_wl_pointer_listener, NULL);
  }
  /* Also on a later capabilities event: a touchscreen can appear after
     startup (a tablet docked, a USB panel plugged in). */
  if ((caps & WL_SEAT_CAPABILITY_TOUCH) && !g_haze_wl_touch) {
    g_haze_wl_touch = wl_seat_get_touch(seat);
    wl_touch_add_listener(g_haze_wl_touch, &haze_wl_touch_listener, NULL);
  }
}
static void haze_wl_seat_name(void *data, struct wl_seat *seat,
                              const char *name) {
  (void)data;
  (void)seat;
  (void)name;
}

static const struct wl_seat_listener haze_wl_seat_listener = {
    haze_wl_seat_capabilities,
    haze_wl_seat_name,
};

static void haze_wl_registry_global(void *data, struct wl_registry *registry,
                                    uint32_t name, const char *interface,
                                    uint32_t version) {
  (void)data;
  if (SDL_strcmp(interface, "wl_seat") == 0 && !g_haze_wl_seat) {
    /* Version 5 is all this needs (it never reads an axis event); asking for
       more than the compositor advertises is a protocol error. */
    g_haze_wl_seat = wl_registry_bind(registry, name, &wl_seat_interface,
                                      version < 5 ? version : 5);
    wl_seat_add_listener(g_haze_wl_seat, &haze_wl_seat_listener, NULL);
  }
}
static void haze_wl_registry_global_remove(void *data,
                                           struct wl_registry *registry,
                                           uint32_t name) {
  (void)data;
  (void)registry;
  (void)name;
}

static const struct wl_registry_listener haze_wl_registry_listener = {
    haze_wl_registry_global,
    haze_wl_registry_global_remove,
};

static struct wl_display *haze_wl_display_of(SDL_Window *window) {
  SDL_PropertiesID props = SDL_GetWindowProperties(window);
  if (!props) {
    return NULL;
  }
  return (struct wl_display *)SDL_GetPointerProperty(
      props, SDL_PROP_WINDOW_WAYLAND_DISPLAY_POINTER, NULL);
}

static struct xdg_toplevel *haze_wl_toplevel_of(SDL_Window *window) {
  SDL_PropertiesID props = SDL_GetWindowProperties(window);
  if (!props) {
    return NULL;
  }
  return (struct xdg_toplevel *)SDL_GetPointerProperty(
      props, SDL_PROP_WINDOW_WAYLAND_XDG_TOPLEVEL_POINTER, NULL);
}

/* Binds our own seat. Called once, when the hit test is installed. Failing
   here is not fatal: g_haze_wl_ready stays false and the hit test falls back
   to SDL_HITTEST_DRAGGABLE, which still gives dragging and resizing -- only
   the double click is lost.

   Only the display is needed. The window's xdg_toplevel is looked up at each
   press instead, because it does not exist yet here: SDL creates it when the
   window is shown, and the hit test is installed on a window still hidden
   (app.App's always is). Requiring it here turned this whole path off. */
static void haze_sdl_wayland_init(SDL_Window *window) {
  const char *driver = SDL_GetCurrentVideoDriver();
  if (!driver || SDL_strcmp(driver, "wayland") != 0) {
    return;
  }
  struct wl_display *display = haze_wl_display_of(window);
  if (!display) {
    return;
  }
  if (!g_haze_wl_seat) {
    struct wl_registry *registry = wl_display_get_registry(display);
    if (!registry) {
      return;
    }
    wl_registry_add_listener(registry, &haze_wl_registry_listener, NULL);
    /* Two round trips: the first delivers the globals, the second the seat's
       capabilities event that the pointer is created from. */
    wl_display_roundtrip(display);
    wl_display_roundtrip(display);
  }
  g_haze_wl_ready = g_haze_wl_seat != NULL && g_haze_wl_pointer != NULL;
}
#endif /* HAZE_SDL_WAYLAND */

/* Does this process, rather than the platform, own presses in a draggable
   region? True only on the Wayland path above. Everywhere else the answer is
   no and the hit test keeps saying DRAGGABLE. */
/* The Wayland backend is the active video driver. */
static bool haze_sdl_video_is_wayland(void) {
  const char *driver = SDL_GetCurrentVideoDriver();
  return driver && SDL_strcmp(driver, "wayland") == 0;
}

static bool haze_sdl_owns_titlebar_press(void) {
#ifdef HAZE_SDL_WAYLAND
  return g_haze_wl_ready;
#else
  return false;
#endif
}

/* ---------- Trampoline function pointer types (must match Haze extern C type
 * declarations) ---------- */

/* Each trampoline is an extern C function with a Haze body in sdl.hz, so its
   C form takes the context first: the one of the Haze code that called
   haze_sdl_pollEvents, handed on. The window's handlers run with it. */
typedef void (*HazeSdlKeyFn)(hzstd_context_t *ctx, void *userdata, int scancode,
                             bool repeat);
typedef void (*HazeSdlResizeFn)(hzstd_context_t *ctx, void *userdata, int width,
                                int height);
typedef void (*HazeSdlMouseMoveFn)(hzstd_context_t *ctx, void *userdata, float x,
                                   float y);
typedef void (*HazeSdlMouseButtonFn)(hzstd_context_t *ctx, void *userdata,
                                     int button, float x, float y);
typedef void (*HazeSdlMouseWheelFn)(hzstd_context_t *ctx, void *userdata,
                                    float x, float y, float mouseX,
                                    float mouseY);
typedef void (*HazeSdlTextInputFn)(hzstd_context_t *ctx, void *userdata,
                                   const char *text);
/* One trampoline for every pen and touch event -- see haze_sdl_dispatch_pen
   and haze_sdl_dispatch_finger for what each argument carries. */
typedef void (*HazeSdlPointerFn)(hzstd_context_t *ctx, void *userdata, int kind,
                                 int device, int64_t id, float x, float y,
                                 float pressure, int buttons);

typedef struct {
  HazeSdlKeyFn keyDown;
  HazeSdlKeyFn keyUp;
  HazeSdlResizeFn resize;
  HazeSdlMouseMoveFn mouseMove;
  HazeSdlMouseButtonFn mouseDown;
  HazeSdlMouseButtonFn mouseUp;
  HazeSdlMouseWheelFn mouseWheel;
  HazeSdlTextInputFn textInput;
  HazeSdlPointerFn pointer;
} haze_sdl_trampolines_t;

static haze_sdl_trampolines_t g_haze_trampolines = {
    NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL};

void haze_sdl_register_trampolines(haze_sdl_trampolines_t t) {
  g_haze_trampolines = t;
}

/* Collapses SDL's left/right modifier variants into 4 clean bits matching
   KeyModifiers's auto-assigned values (Shift=1, Ctrl=2, Alt=4, Gui=8) --
   same "values chosen so a direct cast works" convention sdl.hz's Key enum
   already uses for scancodes. Stateless poll (SDL_GetModState), not tied to
   any specific event -- called on demand from Haze rather than threaded
   through every trampoline signature. */
int haze_sdl_get_modifiers(void) {
  SDL_Keymod m = SDL_GetModState();
  int result = 0;
  if (m & SDL_KMOD_SHIFT)
    result |= 1;
  if (m & SDL_KMOD_CTRL)
    result |= 2;
  if (m & SDL_KMOD_ALT)
    result |= 4;
  if (m & SDL_KMOD_GUI)
    result |= 8;
  return result;
}

void haze_sdl_set_window_event_userdata(SDL_Window *window, void *userdata) {
  if (!window) {
    return;
  }
  SDL_PropertiesID props = SDL_GetWindowProperties(window);
  if (props) {
    SDL_SetPointerProperty(props, HAZE_SDL_EVENT_USERDATA_PROPERTY, userdata);
  }
}

static void *haze_sdl_get_window_event_userdata(SDL_Window *window) {
  if (!window) {
    return NULL;
  }
  SDL_PropertiesID props = SDL_GetWindowProperties(window);
  if (!props) {
    return NULL;
  }
  return SDL_GetPointerProperty(props, HAZE_SDL_EVENT_USERDATA_PROPERTY, NULL);
}

/* -------------------------------------------------------------------------- */

static bool haze_sdl_should_close_all = false;

static void haze_sdl_set_window_should_close(SDL_Window *window, bool value) {
  if (!window) {
    return;
  }

  SDL_PropertiesID props = SDL_GetWindowProperties(window);
  if (props) {
    SDL_SetBooleanProperty(props, HAZE_SDL_SHOULD_CLOSE_PROPERTY, value);
  }
}

static void haze_sdl_set_window_size_changed(SDL_Window *window, bool value) {
  if (!window) {
    return;
  }

  SDL_PropertiesID props = SDL_GetWindowProperties(window);
  if (props) {
    SDL_SetBooleanProperty(props, HAZE_SDL_SIZE_CHANGED_PROPERTY, value);
  }
}

static SDL_GLContext haze_sdl_get_window_gl_context(SDL_Window *window) {
  if (!window) {
    return NULL;
  }

  SDL_PropertiesID props = SDL_GetWindowProperties(window);
  if (!props) {
    return NULL;
  }

  return (SDL_GLContext)SDL_GetPointerProperty(
      props, HAZE_SDL_GL_CONTEXT_PROPERTY, NULL);
}

/* ---------- OS window regions (custom titlebar) ----------

   An application that draws its own titlebar has taken the window's
   decorations away from the platform. SDL_SetWindowHitTest is how it gives
   the platform's own behavior back: for every press, SDL asks this callback
   what kind of surface was hit, and a DRAGGABLE or RESIZE_* answer is handed
   to the window manager instead of being delivered to the application.
   That is what makes dragging, double-click-to-maximize, edge/corner
   snapping, tiling, the window menu and the keyboard move gestures work --
   they are the window manager's own, not a reimplementation.

   The callback runs INSIDE SDL_PollEvent (and, on Windows, inside the OS's
   modal move/resize loop), so it must be cheap, allocation-free and must
   not call back into Haze. It therefore reads a plain array of boxes that
   the UI publishes once a frame -- see haze_sdl_begin_window_regions and
   friends, and ui_components.UIContext.syncWindowRegions for where the
   boxes come from.

   Boxes are in LOGICAL window coordinates, the same space SDL_Point `area`
   and every mouse event use, and are scanned back to front so the last
   overlapping box wins -- i.e. paint order, which is the order the UI emits
   them in, so a close button inside a titlebar simply comes later. */

/* Plenty for a titlebar and its controls; a UI that somehow declares more
   loses the excess rather than growing an allocation inside a per-frame
   path. */
#define HAZE_SDL_MAX_WINDOW_REGIONS 256

/* How far inside the window edge counts as a resize handle, in logical
   pixels. A borderless window has no frame outside itself to grab, so the
   handle has to live within its own bounds. Corners are deliberately much
   larger than edges: a corner is the only way to resize both axes at once
   and it is the hardest target to hit, which is why every desktop toolkit
   over-sizes it the same way. */
#define HAZE_SDL_RESIZE_EDGE 6
#define HAZE_SDL_RESIZE_CORNER 16

typedef struct {
  float x, y, w, h;
  bool draggable;
} haze_sdl_region_t;

typedef struct {
  /* What the hit test reads. */
  int count;
  haze_sdl_region_t regions[HAZE_SDL_MAX_WINDOW_REGIONS];
  /* What the current frame is building. Kept separate so a half-built list
     is never what a hit test sees -- the swap in commit is the only moment
     the visible set changes. */
  int staged;
  haze_sdl_region_t staging[HAZE_SDL_MAX_WINDOW_REGIONS];
} haze_sdl_window_regions_t;

static void SDLCALL haze_sdl_free_window_regions(void *userdata, void *value) {
  (void)userdata;
  SDL_free(value);
}

static haze_sdl_window_regions_t *
haze_sdl_get_window_regions(SDL_Window *window) {
  if (!window) {
    return NULL;
  }
  SDL_PropertiesID props = SDL_GetWindowProperties(window);
  if (!props) {
    return NULL;
  }
  return (haze_sdl_window_regions_t *)SDL_GetPointerProperty(
      props, HAZE_SDL_WINDOW_REGIONS_PROPERTY, NULL);
}

/* Which published box, if any, covers this point. Scanned back to front so the
   last (topmost) match wins -- see the note on paint order above. Returns 1
   for a draggable box, 0 for a hole, -1 for no box at all.

   Shared by the hit test and by the press interception in pollEvents, so the
   two can never disagree about where the titlebar is. */
static int haze_sdl_region_at(const haze_sdl_window_regions_t *store, float x,
                              float y) {
  if (!store) {
    return -1;
  }
  for (int i = store->count - 1; i >= 0; i--) {
    const haze_sdl_region_t *r = &store->regions[i];
    if (x >= r->x && x < r->x + r->w && y >= r->y && y < r->y + r->h) {
      /* A hole stops the scan rather than falling through to whatever is
         underneath: that is what makes it a hole in the titlebar around it,
         which is what a close button needs. */
      return r->draggable ? 1 : 0;
    }
  }
  return -1;
}

static SDL_HitTestResult SDLCALL haze_sdl_hit_test(SDL_Window *window,
                                                   const SDL_Point *area,
                                                   void *data) {
  haze_sdl_window_regions_t *store = (haze_sdl_window_regions_t *)data;
  if (!window || !area) {
    return SDL_HITTEST_NORMAL;
  }

  const SDL_WindowFlags flags = SDL_GetWindowFlags(window);

  /* Resize handles are checked BEFORE the published boxes, so the top edge
     of a titlebar that reaches the window's own top edge still resizes --
     the same precedence a real window frame has, where the frame sits
     outside the titlebar. Skipped entirely when the window cannot be
     resized, or is maximized or fullscreen: dragging the edge of a
     maximized window resizes nothing and would only swallow the click. */
  if ((flags & SDL_WINDOW_RESIZABLE) &&
      !(flags & (SDL_WINDOW_MAXIMIZED | SDL_WINDOW_FULLSCREEN))) {
    int w = 0, h = 0;
    SDL_GetWindowSize(window, &w, &h);
    if (w > 0 && h > 0) {
      const bool left = area->x < HAZE_SDL_RESIZE_EDGE;
      const bool right = area->x >= w - HAZE_SDL_RESIZE_EDGE;
      const bool top = area->y < HAZE_SDL_RESIZE_EDGE;
      const bool bottom = area->y >= h - HAZE_SDL_RESIZE_EDGE;
      const bool cornerLeft = area->x < HAZE_SDL_RESIZE_CORNER;
      const bool cornerRight = area->x >= w - HAZE_SDL_RESIZE_CORNER;
      const bool cornerTop = area->y < HAZE_SDL_RESIZE_CORNER;
      const bool cornerBottom = area->y >= h - HAZE_SDL_RESIZE_CORNER;

      /* A corner counts when EITHER axis is within the thin edge and the
         other is within the fat corner band -- an L-shaped zone, so the
         corner is easy to grab from along either edge without stealing a
         16px-tall strip from the whole edge. */
      if ((top && cornerLeft) || (left && cornerTop))
        return SDL_HITTEST_RESIZE_TOPLEFT;
      if ((top && cornerRight) || (right && cornerTop))
        return SDL_HITTEST_RESIZE_TOPRIGHT;
      if ((bottom && cornerLeft) || (left && cornerBottom))
        return SDL_HITTEST_RESIZE_BOTTOMLEFT;
      if ((bottom && cornerRight) || (right && cornerBottom))
        return SDL_HITTEST_RESIZE_BOTTOMRIGHT;
      if (top)
        return SDL_HITTEST_RESIZE_TOP;
      if (bottom)
        return SDL_HITTEST_RESIZE_BOTTOM;
      if (left)
        return SDL_HITTEST_RESIZE_LEFT;
      if (right)
        return SDL_HITTEST_RESIZE_RIGHT;
    }
  }

  if (haze_sdl_region_at(store, (float)area->x, (float)area->y) == 1) {
    /* Where this process owns the press (Wayland), the region must NOT be
       reported as draggable. SDL would take the press for its own move grab
       and swallow it, and the click count -- and with it double-click to
       maximize -- would be unobservable to everyone. The compositor still
       performs the move; it is just asked for it from pollEvents instead.
       Everywhere else DRAGGABLE is the better answer, because the platform
       then supplies the whole gesture set itself. */
    return haze_sdl_owns_titlebar_press() ? SDL_HITTEST_NORMAL
                                          : SDL_HITTEST_DRAGGABLE;
  }

  return SDL_HITTEST_NORMAL;
}

#ifdef HAZE_SDL_WAYLAND
/* A pointer button event inside a draggable region, on the backend where those
   belong to this process. Returns true when the event has been consumed and
   must not be forwarded -- which mirrors exactly what SDL does for a draggable
   region on every other backend, so the UI above sees the same thing (nothing)
   no matter which platform it is running on.

     left press    second click toggles maximize; otherwise the compositor is
                   asked to take the window over for a drag.
     right press   the window menu -- the other half of what a titlebar does,
                   and a plain protocol request.
     release       swallowed, so the application never sees an up whose down
                   it was never given.

   Note what is NOT reimplemented here: the move is xdg_toplevel_move, so
   snapping, tiling and edge gestures stay the compositor's, and maximize is
   SDL_MaximizeWindow, i.e. xdg_toplevel_set_maximized. Only the decision of
   which gesture the user just made is taken here. */
static bool haze_sdl_handle_titlebar_event(SDL_Window *window,
                                           const SDL_Event *event, bool down) {
  if (!window || !haze_sdl_owns_titlebar_press()) {
    return false;
  }
  const haze_sdl_window_regions_t *store = haze_sdl_get_window_regions(window);
  if (haze_sdl_region_at(store, event->button.x, event->button.y) != 1) {
    return false;
  }
  if (!down) {
    return true;
  }

  struct xdg_toplevel *toplevel = haze_wl_toplevel_of(window);
  struct wl_display *display = haze_wl_display_of(window);
  /* A grab request carrying a serial we never actually saw is silently
     ignored by the compositor; better to let the press through as an ordinary
     click than to swallow it for a request that will do nothing. */
  if (!toplevel || !display || g_haze_wl_serial == 0) {
    return false;
  }

  if (event->button.button == SDL_BUTTON_RIGHT) {
    xdg_toplevel_show_window_menu(toplevel, g_haze_wl_seat, g_haze_wl_serial,
                                  (int32_t)event->button.x,
                                  (int32_t)event->button.y);
    wl_display_flush(display);
    return true;
  }

  if (event->button.button != SDL_BUTTON_LEFT) {
    return false;
  }

  if (event->button.clicks >= 2) {
    if (SDL_GetWindowFlags(window) & SDL_WINDOW_MAXIMIZED) {
      SDL_RestoreWindow(window);
    } else {
      SDL_MaximizeWindow(window);
    }
    return true;
  }

  xdg_toplevel_move(toplevel, g_haze_wl_seat, g_haze_wl_serial);
  wl_display_flush(display);
  return true;
}

/* A finger on a draggable region, on Wayland -- the touch half of the above,
   and the same three gestures a touch toolkit's titlebar reads:

     drag        once the finger has travelled past the slop, the compositor
                 takes the window over (xdg_toplevel_move with the finger's
                 own down serial), exactly as for a mouse drag
     double tap  maximize / restore
     long press  the window menu -- the touch screen's right click

   The move waits for the slop, unlike the pointer's, because a finger has no
   second button: moving at once would leave no way to long-press for the
   menu, and a move grab that has already begun takes every later event of
   that finger away from this process.

   Thresholds are ui_components' own (TOUCH_SLOP_PX, LONG_PRESS_SECONDS,
   DOUBLE_TAP_SLOP_PX, DOUBLE_CLICK_TIME_SECONDS), so a titlebar reads a
   finger the same way the rest of the UI does. */
#define HAZE_TITLEBAR_TOUCH_SLOP 10.0f
#define HAZE_TITLEBAR_LONG_PRESS_NS 500000000ull
#define HAZE_TITLEBAR_DOUBLE_TAP_NS 500000000ull
#define HAZE_TITLEBAR_DOUBLE_TAP_SLOP 24.0f

static struct {
  /* A finger went down on the titlebar and has not lifted. */
  bool active;
  /* ...and has become a move, or brought up the menu: nothing else it does
     is a gesture any more. */
  bool claimed;
  SDL_FingerID finger;
  SDL_WindowID window;
  uint32_t serial;
  float x, y;
  Uint64 downNs;
  /* The previous tap on the titlebar, for the double tap. */
  bool tapped;
  Uint64 tapNs;
  float tapX, tapY;
} g_haze_titlebar_touch;

static float haze_absf(float v) { return v < 0.0f ? -v : v; }

/* Returns true when the finger event was the titlebar's and must not reach
   the UI. `kind` is haze_sdl_dispatch_pointer's: 0 down, 1 up, 2 move,
   3 cancel. `x`/`y` are logical window coordinates. */
static bool haze_sdl_handle_titlebar_touch(SDL_Window *window, int kind,
                                           SDL_FingerID finger, float x,
                                           float y) {
  if (g_haze_titlebar_touch.active) {
    if (finger != g_haze_titlebar_touch.finger) {
      return false;
    }
    SDL_Window *owner = SDL_GetWindowFromID(g_haze_titlebar_touch.window);
    struct xdg_toplevel *toplevel = owner ? haze_wl_toplevel_of(owner) : NULL;
    struct wl_display *display = owner ? haze_wl_display_of(owner) : NULL;
    if (kind == 2) {
      if (!g_haze_titlebar_touch.claimed && toplevel && display &&
          (haze_absf(x - g_haze_titlebar_touch.x) > HAZE_TITLEBAR_TOUCH_SLOP ||
           haze_absf(y - g_haze_titlebar_touch.y) > HAZE_TITLEBAR_TOUCH_SLOP)) {
        xdg_toplevel_move(toplevel, g_haze_wl_seat,
                          g_haze_titlebar_touch.serial);
        wl_display_flush(display);
        g_haze_titlebar_touch.claimed = true;
        g_haze_titlebar_touch.tapped = false;
      }
      return true;
    }
    if (kind == 1 && !g_haze_titlebar_touch.claimed && owner) {
      Uint64 now = SDL_GetTicksNS();
      bool doubleTap =
          g_haze_titlebar_touch.tapped &&
          now - g_haze_titlebar_touch.tapNs <= HAZE_TITLEBAR_DOUBLE_TAP_NS &&
          haze_absf(x - g_haze_titlebar_touch.tapX) <=
              HAZE_TITLEBAR_DOUBLE_TAP_SLOP &&
          haze_absf(y - g_haze_titlebar_touch.tapY) <=
              HAZE_TITLEBAR_DOUBLE_TAP_SLOP;
      if (doubleTap) {
        if (SDL_GetWindowFlags(owner) & SDL_WINDOW_MAXIMIZED) {
          SDL_RestoreWindow(owner);
        } else {
          SDL_MaximizeWindow(owner);
        }
        g_haze_titlebar_touch.tapped = false;
      } else {
        g_haze_titlebar_touch.tapped = true;
        g_haze_titlebar_touch.tapNs = now;
        g_haze_titlebar_touch.tapX = x;
        g_haze_titlebar_touch.tapY = y;
      }
    }
    if (kind == 1 || kind == 3) {
      g_haze_titlebar_touch.active = false;
    }
    return true;
  }

  if (kind != 0 || !window || !g_haze_wl_seat || !g_haze_wl_touch) {
    return false;
  }
  const haze_sdl_window_regions_t *store = haze_sdl_get_window_regions(window);
  if (haze_sdl_region_at(store, x, y) != 1) {
    return false;
  }
  /* SDL numbers a Wayland touch point id+1 (touch_handler_down), which is
     what gets from its finger back to the wl_touch id the serial is kept
     under. A down whose serial never reached our seat is let through to the
     UI rather than swallowed for a grab the compositor would ignore. */
  uint32_t serial = haze_wl_touch_serial((int32_t)finger - 1);
  if (serial == 0 || !haze_wl_toplevel_of(window)) {
    return false;
  }
  g_haze_titlebar_touch.active = true;
  g_haze_titlebar_touch.claimed = false;
  g_haze_titlebar_touch.finger = finger;
  g_haze_titlebar_touch.window = SDL_GetWindowID(window);
  g_haze_titlebar_touch.serial = serial;
  g_haze_titlebar_touch.x = x;
  g_haze_titlebar_touch.y = y;
  g_haze_titlebar_touch.downNs = SDL_GetTicksNS();
  return true;
}

/* The long press has no event of its own -- a resting finger reports
   nothing -- so it is checked once per pollEvents, after the queue. */
static void haze_sdl_titlebar_touch_tick(void) {
  if (!g_haze_titlebar_touch.active || g_haze_titlebar_touch.claimed) {
    return;
  }
  if (SDL_GetTicksNS() - g_haze_titlebar_touch.downNs <
      HAZE_TITLEBAR_LONG_PRESS_NS) {
    return;
  }
  SDL_Window *owner = SDL_GetWindowFromID(g_haze_titlebar_touch.window);
  struct xdg_toplevel *toplevel = owner ? haze_wl_toplevel_of(owner) : NULL;
  struct wl_display *display = owner ? haze_wl_display_of(owner) : NULL;
  g_haze_titlebar_touch.claimed = true;
  g_haze_titlebar_touch.tapped = false;
  if (!toplevel || !display) {
    return;
  }
  xdg_toplevel_show_window_menu(toplevel, g_haze_wl_seat,
                                g_haze_titlebar_touch.serial,
                                (int32_t)g_haze_titlebar_touch.x,
                                (int32_t)g_haze_titlebar_touch.y);
  wl_display_flush(display);
}
#else
static bool haze_sdl_handle_titlebar_event(SDL_Window *window,
                                           const SDL_Event *event, bool down) {
  (void)window;
  (void)event;
  (void)down;
  return false;
}
static bool haze_sdl_handle_titlebar_touch(SDL_Window *window, int kind,
                                           SDL_FingerID finger, float x,
                                           float y) {
  (void)window;
  (void)kind;
  (void)finger;
  (void)x;
  (void)y;
  return false;
}
static void haze_sdl_titlebar_touch_tick(void) {}
#endif

/* Installs the hit test and the per-window box store. Returns false when the
   video backend has no hit-test support, in which case a borderless window
   simply cannot be dragged or resized -- worth reporting rather than
   silently producing an immovable window. */
bool haze_sdl_enableWindowHitTest(SDL_Window *window) {
  if (!window) {
    return false;
  }

#ifdef HAZE_SDL_WAYLAND
  /* Decides which of the two strategies above this window will use. Best
     effort: if the seat cannot be bound, the hit test simply keeps reporting
     DRAGGABLE and dragging and resizing still work. */
  haze_sdl_wayland_init(window);
#endif

  haze_sdl_window_regions_t *store = haze_sdl_get_window_regions(window);
  if (!store) {
    SDL_PropertiesID props = SDL_GetWindowProperties(window);
    if (!props) {
      return false;
    }
    store = (haze_sdl_window_regions_t *)SDL_calloc(
        1, sizeof(haze_sdl_window_regions_t));
    if (!store) {
      return false;
    }
    /* Owned by the window: freed with it, so nothing has to remember to. */
    if (!SDL_SetPointerPropertyWithCleanup(
            props, HAZE_SDL_WINDOW_REGIONS_PROPERTY, store,
            haze_sdl_free_window_regions, NULL)) {
      SDL_free(store);
      return false;
    }
  }

  return SDL_SetWindowHitTest(window, haze_sdl_hit_test, store);
}

void haze_sdl_beginWindowRegions(SDL_Window *window) {
  haze_sdl_window_regions_t *store = haze_sdl_get_window_regions(window);
  if (store) {
    store->staged = 0;
  }
}

void haze_sdl_pushWindowRegion(SDL_Window *window, float x, float y, float w,
                               float h, bool draggable) {
  haze_sdl_window_regions_t *store = haze_sdl_get_window_regions(window);
  if (!store || store->staged >= HAZE_SDL_MAX_WINDOW_REGIONS) {
    return;
  }
  /* A zero-area box can never be hit; dropping it here keeps the scan short
     rather than making every hit test step over it. */
  if (w <= 0.0f || h <= 0.0f) {
    return;
  }
  haze_sdl_region_t *r = &store->staging[store->staged++];
  r->x = x;
  r->y = y;
  r->w = w;
  r->h = h;
  r->draggable = draggable;
}

void haze_sdl_commitWindowRegions(SDL_Window *window) {
  haze_sdl_window_regions_t *store = haze_sdl_get_window_regions(window);
  if (!store) {
    return;
  }
  SDL_memcpy(store->regions, store->staging,
             (size_t)store->staged * sizeof(haze_sdl_region_t));
  store->count = store->staged;
}

/* ---------- Window state ----------

   Minimize/maximize/restore go through SDL rather than being emulated, so a
   custom titlebar's buttons do exactly what the platform's own buttons do
   (including the animations and the taskbar/dock behavior that come with
   them). */

void haze_sdl_minimizeWindow(SDL_Window *window) {
  if (window) {
    SDL_MinimizeWindow(window);
  }
}

void haze_sdl_maximizeWindow(SDL_Window *window) {
  if (window) {
    SDL_MaximizeWindow(window);
  }
}

void haze_sdl_restoreWindow(SDL_Window *window) {
  if (window) {
    SDL_RestoreWindow(window);
  }
}

bool haze_sdl_windowIsMaximized(SDL_Window *window) {
  if (!window) {
    return false;
  }
  return (SDL_GetWindowFlags(window) & SDL_WINDOW_MAXIMIZED) != 0;
}

bool haze_sdl_windowIsBorderless(SDL_Window *window) {
  if (!window) {
    return false;
  }
  return (SDL_GetWindowFlags(window) & SDL_WINDOW_BORDERLESS) != 0;
}

bool haze_sdl_windowIsMinimized(SDL_Window *window) {
  if (!window) {
    return false;
  }
  return (SDL_GetWindowFlags(window) & SDL_WINDOW_MINIMIZED) != 0;
}

/* ---------- Where a window is, to put it back there ----------

   What an application remembers of its window between runs: the geometry it
   returns to when restored, whether it was maximized, and -- where the
   platform lets an application place its windows -- the displays it could go
   on. */

/* From the window-floating-rect patch to SDL. */
extern bool SDL_HazeGetWindowFloatingRect(SDL_Window *window, SDL_Rect *rect);

/* The size and position the window returns to when it is restored: its own
   while it is neither maximized nor tiled, the one it had before otherwise.
   An empty rect for no window. The position means nothing where
   haze_sdl_applicationPlacesWindows is false. */
SDL_Rect haze_sdl_getWindowRestoreRect(SDL_Window *window) {
  SDL_Rect rect = {0, 0, 0, 0};
  if (window && !SDL_HazeGetWindowFloatingRect(window, &rect)) {
    SDL_zero(rect);
  }
  return rect;
}

/* Can an application put its window where it wants, and learn where it is?
   Not on Wayland: there the compositor alone places windows and never tells
   a client where one is. Everywhere else it can. */
bool haze_sdl_applicationPlacesWindows(void) {
  return !haze_sdl_video_is_wayland();
}

/* The connected displays, the primary one first (SDL keeps it there). */
int haze_sdl_getDisplayCount(void) {
  int count = 0;
  SDL_DisplayID *displays = SDL_GetDisplays(&count);
  SDL_free(displays);
  return count;
}

/* The part of display `index` a window may cover -- without the taskbar,
   dock or panels -- in the desktop's coordinates. An empty rect for an index
   out of range. */
SDL_Rect haze_sdl_getDisplayWorkArea(int index) {
  SDL_Rect rect = {0, 0, 0, 0};
  int count = 0;
  SDL_DisplayID *displays = SDL_GetDisplays(&count);
  if (displays && index >= 0 && index < count &&
      !SDL_GetDisplayUsableBounds(displays[index], &rect)) {
    SDL_zero(rect);
  }
  SDL_free(displays);
  return rect;
}

/* Asks the window to close, by pushing the very event the platform's own
   close button pushes.

   This is deliberately NOT a shortcut to the should-close flag. A close
   started from a custom titlebar has to run the identical sequence a close
   started by the window manager does -- the same event, through the same
   queue, into the same handler in haze_sdl_pollEvents -- or an application
   ends up with two shutdown paths that quietly drift apart. */
void haze_sdl_requestWindowClose(SDL_Window *window) {
  if (!window) {
    return;
  }
  SDL_Event event;
  SDL_zero(event);
  event.type = SDL_EVENT_WINDOW_CLOSE_REQUESTED;
  event.window.timestamp = SDL_GetTicksNS();
  event.window.windowID = SDL_GetWindowID(window);
  SDL_PushEvent(&event);
}

/* platform_decorations: will any window ask the platform for its titlebar and
   frame? On Wayland a compositor that draws none for its clients (GNOME)
   leaves that to the client, and SDL gets them from libdecor -- whose GTK
   plugin SDL loads when it initializes, before there is a window to need it.
   For an application that draws its own titlebar that is all of GTK 3, its
   theme, its fonts and cairo brought up for nothing: about 40 MB. The hint has
   to be set before SDL_Init, and an SDL_VIDEO_WAYLAND_ALLOW_LIBDECOR in the
   environment still wins over it.

   Click-through: by default SDL drops the press that activates a window (on
   Wayland, X11, Windows and macOS alike), so a click into an unfocused window
   only focuses it and the button under the pointer needs a second click --
   closing an unfocused window took two clicks on its X. A desktop
   application focuses AND clicks in one go, so every haze window does.

   Screen saver: SDL disables it the moment its video starts, for games, which
   on Wayland gives every window an idle inhibitor: no dimming, blanking,
   locking or idle suspend while any haze application was open. A haze
   application keeps the screen awake only while it asks to, see
   haze_sdl_keepScreenAwake. SDL reads the hint once, in SDL_VideoInit, so it
   has to be set before SDL_Init (and again for every init: SDL_Quit forgets
   every hint); at override priority, so that an SDL_VIDEO_ALLOW_SCREENSAVER
   in the environment cannot switch it on either. */
bool haze_sdl_init(bool platform_decorations) {
  haze_sdl_should_close_all = false;
  if (!platform_decorations) {
    SDL_SetHint(SDL_HINT_VIDEO_WAYLAND_ALLOW_LIBDECOR, "0");
  }
  SDL_SetHint(SDL_HINT_MOUSE_FOCUS_CLICKTHROUGH, "1");
  SDL_SetHintWithPriority(SDL_HINT_VIDEO_ALLOW_SCREENSAVER, "1",
                          SDL_HINT_OVERRIDE);
  /* A window closed by the window manager is that window's close
     (SDL_EVENT_WINDOW_CLOSE_REQUESTED, its should-close below), never the
     program being asked to quit. SDL also sends SDL_EVENT_QUIT when the last
     visible window is closed while no tray is up, which ended a program that
     hides its window on close (AppOptions.hideOnClose) the moment the window
     manager closed it. SDL_EVENT_QUIT stays what the system sends: the end
     of the session. */
  SDL_SetHintWithPriority(SDL_HINT_QUIT_ON_LAST_WINDOW_CLOSE, "0",
                          SDL_HINT_OVERRIDE);
  /* SIGINT and SIGTERM belong to the Haze runtime (sys.onSignal: the process
     blocks them in every thread and one hidden thread takes them), so SDL
     must not install its own handlers, which would turn them into
     SDL_EVENT_QUIT behind the program's back. Override priority, so that an
     SDL_NO_SIGNAL_HANDLERS in the environment cannot switch them back on. */
  SDL_SetHintWithPriority(SDL_HINT_NO_SIGNAL_HANDLERS, "1", SDL_HINT_OVERRIDE);
  return SDL_Init(SDL_INIT_VIDEO);
}

void haze_sdl_terminate(void) {
  haze_sdl_should_close_all = false;
  SDL_Quit();
}

/* SDL calls keeping the screen awake "disabling the screen saver"; it is one
   switch for the whole process, and SDL_Quit switches it off. What each
   platform does with it, in the SDL this module builds (no D-Bus, no
   XScreenSaver extension, see build-sdl.hz):
   - Wayland: an idle inhibitor on the surface of every window, those created
     later included. The compositor honours one only while its window is
     visible, so a process without a visible window keeps nothing awake.
   - Windows: SetThreadExecutionState(ES_DISPLAY_REQUIRED) on the calling
     thread, which has to be the main thread.
   - macOS: a PreventUserIdleDisplaySleep power assertion.
   - X11: only the X server's own screen saver is held off; a desktop's own
     idle handling (GNOME's) never sees it.
   false where the platform has no way to (SDL's offscreen and dummy drivers,
   or video not initialized), with the reason in SDL_GetError. */
bool haze_sdl_keepScreenAwake(bool on) {
  return on ? SDL_DisableScreenSaver() : SDL_EnableScreenSaver();
}

/* positioned: put the window at (x, y), in the desktop's coordinates, rather
   than where the platform would place it. Ignored where the platform places
   every window itself (Wayland, see haze_sdl_applicationPlacesWindows).

   maximized: the window starts maximized, with width x height as the size it
   returns to when restored. On a hidden window SDL holds the state until
   haze_sdl_showWindow. */
SDL_Window *haze_sdl_createWindow(int width, int height, const char *title,
                                  bool noApi, bool borderless, bool hidden,
                                  bool positioned, int x, int y,
                                  bool maximized) {
  SDL_WindowFlags flags = SDL_WINDOW_RESIZABLE | SDL_WINDOW_HIGH_PIXEL_DENSITY;
  if (maximized) {
    flags |= SDL_WINDOW_MAXIMIZED;
  }
  /* Born off-screen, to be shown by haze_sdl_showWindow once there is
     something to show. A window is mapped the instant it is created, and
     from that instant the compositor has to paint SOMETHING for it -- but
     the first frame cannot exist yet, because the GPU device, the swapchain
     and the pipelines it needs are all built after this call returns. What
     gets painted in the meantime is an empty surface: the black rectangle
     that flashes before an app appears. Creating hidden closes that window
     entirely -- the window is only handed to the compositor once its first
     frame has been presented, so its very first painted pixels are the UI. */
  if (hidden) {
    flags |= SDL_WINDOW_HIDDEN;
  }
  /* Takes the platform's titlebar and frame away -- the application draws
     both itself from here on. Set at CREATION rather than toggled afterwards
     because on some backends (Wayland in particular, where decorations are
     negotiated with the compositor as the surface is first mapped) flipping
     it later re-maps the window and makes it flicker. See
     haze_sdl_enableWindowHitTest, which is what gives the borderless window
     its dragging and resizing back. */
  if (borderless) {
    flags |= SDL_WINDOW_BORDERLESS;
  }
  if (!noApi) {
    SDL_GL_SetAttribute(SDL_GL_CONTEXT_MAJOR_VERSION, 3);
    SDL_GL_SetAttribute(SDL_GL_CONTEXT_MINOR_VERSION, 3);
    SDL_GL_SetAttribute(SDL_GL_CONTEXT_PROFILE_MASK,
                        SDL_GL_CONTEXT_PROFILE_CORE);
    flags |= SDL_WINDOW_OPENGL;
  }

  SDL_PropertiesID createProps = SDL_CreateProperties();
  if (!createProps) {
    return NULL;
  }
  SDL_SetStringProperty(createProps, SDL_PROP_WINDOW_CREATE_TITLE_STRING,
                        title);
  SDL_SetNumberProperty(createProps, SDL_PROP_WINDOW_CREATE_WIDTH_NUMBER,
                        width);
  SDL_SetNumberProperty(createProps, SDL_PROP_WINDOW_CREATE_HEIGHT_NUMBER,
                        height);
  if (positioned) {
    SDL_SetNumberProperty(createProps, SDL_PROP_WINDOW_CREATE_X_NUMBER, x);
    SDL_SetNumberProperty(createProps, SDL_PROP_WINDOW_CREATE_Y_NUMBER, y);
  }
  SDL_SetNumberProperty(createProps, SDL_PROP_WINDOW_CREATE_FLAGS_NUMBER,
                        (Sint64)flags);
  SDL_Window *window = SDL_CreateWindowWithProperties(createProps);
  SDL_DestroyProperties(createProps);
  if (!window) {
    return NULL;
  }

  haze_sdl_set_window_should_close(window, false);
  haze_sdl_set_window_size_changed(window, true);

  /* Layout/unicode-aware character events (SDL_EVENT_TEXT_INPUT) only fire
     once text input is "started" for the window. Started here so a host that
     knows nothing about text focus still gets them for the window's whole
     lifetime; a host that does know -- ui_components reports whether the
     focused element takes text -- switches it off and on again through
     haze_sdl_setTextInputActive, which is what brings the on-screen keyboard
     up only for a text field. */
  SDL_StartTextInput(window);

  if (!noApi) {
    SDL_GLContext context = SDL_GL_CreateContext(window);
    if (!context) {
      SDL_DestroyWindow(window);
      return NULL;
    }

    SDL_PropertiesID props = SDL_GetWindowProperties(window);
    if (props) {
      SDL_SetPointerProperty(props, HAZE_SDL_GL_CONTEXT_PROPERTY, context);
    }

    if (!SDL_GL_MakeCurrent(window, context)) {
      SDL_GL_DestroyContext(context);
      SDL_DestroyWindow(window);
      return NULL;
    }
  }

  return window;
}

/* Maps the window created hidden above. Where a window is on screen the
   moment it is shown, this is called after the first frame has been
   presented into it, so the window's first appearance is that frame; where
   it is not, before -- see haze_sdl_windowsAppearWithFirstFrame. */
#ifdef HAZE_SDL_WAYLAND
/* Whether the platform gave a window that was just shown the focus.

   Showing a window asks for the focus; the compositor decides, and may
   decline (focus-stealing prevention). A window that is on screen without the
   focus it was opened for is a state an application has to hear about -- one
   that only exists while it is in use, like a tray popup, must not stay
   open in it -- yet nothing reports a refusal as such.

   What the protocol does give is the moment the answer is in: the compositor
   decides when it maps the window, which is when the first frame arrives, and
   sends its answer -- the xdg_toplevel configure with or without "activated"
   -- while handling that commit, before it presents the frame and so before
   it fires that frame's callback. So a frame callback requested now, which
   the first frame's commit carries, completes after the answer has arrived;
   if the window is not active then, it was refused. (Measured on Mutter 48:
   the activated configure, then the callback, every time.)

   Only on Wayland, where that order holds. Elsewhere no refusal is reported,
   which leaves those platforms exactly as they were. */
bool haze_sdl_windowHasFocus(SDL_Window *window);

static void haze_wl_first_frame_done(void *data, struct wl_callback *callback,
                                     uint32_t time) {
  (void)time;
  wl_callback_destroy(callback);
  SDL_Window *window = SDL_GetWindowFromID((SDL_WindowID)(uintptr_t)data);
  if (!window) {
    return;
  }
  SDL_PropertiesID props = SDL_GetWindowProperties(window);
  SDL_ClearProperty(props, HAZE_SDL_FIRST_FRAME_PROPERTY);
  if (!haze_sdl_windowHasFocus(window)) {
    SDL_SetBooleanProperty(props, HAZE_SDL_FOCUS_REFUSED_PROPERTY, true);
  }
}

static const struct wl_callback_listener haze_wl_first_frame_listener = {
    haze_wl_first_frame_done,
};

/* Drops a first-frame watch whose answer is no longer wanted: the window is
   being hidden, so that frame may never come. */
static void haze_sdl_unwatch_first_frame(SDL_Window *window) {
  SDL_PropertiesID props = SDL_GetWindowProperties(window);
  struct wl_callback *pending = (struct wl_callback *)SDL_GetPointerProperty(
      props, HAZE_SDL_FIRST_FRAME_PROPERTY, NULL);
  if (pending) {
    wl_callback_destroy(pending);
    SDL_ClearProperty(props, HAZE_SDL_FIRST_FRAME_PROPERTY);
  }
  SDL_ClearProperty(props, HAZE_SDL_FOCUS_REFUSED_PROPERTY);
}

static void haze_sdl_watch_first_frame(SDL_Window *window) {
  if (!haze_sdl_video_is_wayland()) {
    return;
  }
  SDL_PropertiesID props = SDL_GetWindowProperties(window);
  struct wl_surface *surface = (struct wl_surface *)SDL_GetPointerProperty(
      props, SDL_PROP_WINDOW_WAYLAND_SURFACE_POINTER, NULL);
  if (!surface) {
    return;
  }
  haze_sdl_unwatch_first_frame(window);
  /* On the surface's own queue, the default one SDL dispatches, so the
     callback runs in pollEvents after everything the compositor sent before
     it -- the activated configure included. */
  struct wl_callback *callback = wl_surface_frame(surface);
  wl_callback_add_listener(callback, &haze_wl_first_frame_listener,
                           (void *)(uintptr_t)SDL_GetWindowID(window));
  SDL_SetPointerProperty(props, HAZE_SDL_FIRST_FRAME_PROPERTY, callback);
}
#endif

void haze_sdl_showWindow(SDL_Window *window) {
  if (!window) {
    return;
  }
  /* A hidden window's flags include the state it is to be shown in. */
  const SDL_WindowFlags flags = SDL_GetWindowFlags(window);
  const bool wasHidden = (flags & SDL_WINDOW_HIDDEN) != 0;
  SDL_ShowWindow(window);
#ifdef HAZE_SDL_WAYLAND
  if (wasHidden) {
    /* A window shown maximized must have its maximized size before its first
       frame. On Wayland SDL asks for the maximized state only once the
       window's first configure has been answered, so the compositor's reply
       is still on its way when SDL_ShowWindow returns; a frame drawn then
       would map the window at its restored size, and it would visibly jump
       to maximized a moment later. Waiting for that reply (one round trip)
       lets the first frame come out at the right size. */
    if ((flags & SDL_WINDOW_MAXIMIZED) && haze_sdl_video_is_wayland()) {
      SDL_SyncWindow(window);
    }
    haze_sdl_watch_first_frame(window);
  }
#else
  (void)wasHidden;
#endif
}

/* True once, for a window just shown that the platform did not give the
   focus -- see haze_wl_first_frame_done. */
bool haze_sdl_consumeFocusRefused(SDL_Window *window) {
  if (!window) {
    return false;
  }
  SDL_PropertiesID props = SDL_GetWindowProperties(window);
  bool refused =
      SDL_GetBooleanProperty(props, HAZE_SDL_FOCUS_REFUSED_PROPERTY, false);
  if (refused) {
    SDL_ClearProperty(props, HAZE_SDL_FOCUS_REFUSED_PROPERTY);
  }
  return refused;
}

/* Does a shown window stay off the screen until its first frame arrives?

   On Wayland it does: an xdg_toplevel is mapped by the first buffer committed
   to it after the compositor's configure (which SDL_ShowWindow waits for),
   and until then nothing of it is on screen at all. So there a window is
   shown first and drawn into after, and nothing is presented into a hidden
   one.

   That order is not a nicety. A hidden Wayland window's surface has no role,
   so the compositor has nothing on screen to attach a frame to: Mutter 48
   dereferences that missing actor for any commit that carries a target
   presentation time, which Mesa's Vulkan WSI puts on every FIFO present once
   the swapchain has seen a presentation result -- even a discarded one --
   and the whole session goes down with it (mutter#4108, fixed in 49).

   Everywhere else a window is on screen the moment it is shown, showing
   whatever its surface holds, so the first frame is drawn into the still
   hidden window and the window shown after. */
bool haze_sdl_windowsAppearWithFirstFrame(void) {
  return haze_sdl_video_is_wayland();
}

/* Unmaps the window without destroying it: the surface, the GL context and
   the swapchain all survive, so a later haze_sdl_showWindow puts the window
   back with its contents (and its size and position) intact. This is what a
   close-to-tray or hide-to-background application wants -- destroying the
   window and recreating it would throw the whole GPU device away and pay for
   it again on the way back.

   Not the same thing as minimizing: a minimized window is still a window the
   platform knows about, with a taskbar/dock entry and a thumbnail; a hidden
   one is gone from the desktop entirely until it is shown again.

   The window is off the screen by the time this returns. SDL_HideWindow alone
   does not promise that: on Wayland it only QUEUES the unmap in the client's
   outgoing buffer, and nothing sends it until the next event pump. A caller
   that hides the window and then works without pumping -- saving on the way
   out is the usual one -- left the window on screen, frozen, for as long as
   that work took. SDL_SyncWindow sends the request and waits for the
   compositor to have processed it. */
void haze_sdl_hideWindow(SDL_Window *window) {
  if (!window) {
    return;
  }
#ifdef HAZE_SDL_WAYLAND
  haze_sdl_unwatch_first_frame(window);
#endif
  SDL_HideWindow(window);
  SDL_SyncWindow(window);
}

/* False while the window is unmapped -- whether because it was created with
   WindowConfig.hidden and not yet shown, or because haze_sdl_hideWindow put
   it away. A MINIMIZED window is still visible by this measure: it is mapped,
   the platform just isn't showing it to anyone right now. */
bool haze_sdl_windowIsVisible(SDL_Window *window) {
  if (!window) {
    return false;
  }
  return (SDL_GetWindowFlags(window) & SDL_WINDOW_HIDDEN) == 0;
}

/* Asks for the window to come to the front and take the keyboard focus.

   A REQUEST, not a command: every desktop platform reserves the right to
   refuse it, because an application that can focus itself at will is an
   application that can steal the keystrokes someone is typing into another
   one. What a refusal looks like differs -- Windows tends to flash the
   taskbar button instead, Wayland compositors may do nothing at all -- so
   the boolean says whether SDL accepted the request, not whether the window
   ended up focused. The one reliable answer to that is the
   SDL_EVENT_WINDOW_FOCUS_GAINED that follows a request the platform honored.

   Raising an unmapped window does nothing on most backends: show it first
   (see haze_sdl_showWindow), then raise. */
bool haze_sdl_raiseWindow(SDL_Window *window) {
  if (!window) {
    return false;
  }
  return SDL_RaiseWindow(window);
}

void haze_sdl_destroyWindow(SDL_Window *window) {
  if (!window) {
    return;
  }

  SDL_GLContext context = haze_sdl_get_window_gl_context(window);
  if (context) {
    SDL_GL_MakeCurrent(window, NULL);
    SDL_GL_DestroyContext(context);
  }

  SDL_DestroyWindow(window);
}

bool haze_sdl_windowShouldClose(SDL_Window *window) {
  if (haze_sdl_should_close_all) {
    return true;
  }

  if (!window) {
    return true;
  }

  SDL_PropertiesID props = SDL_GetWindowProperties(window);
  if (!props) {
    return false;
  }

  return SDL_GetBooleanProperty(props, HAZE_SDL_SHOULD_CLOSE_PROPERTY, false);
}

void haze_sdl_setWindowShouldClose(SDL_Window *window, bool value) {
  haze_sdl_set_window_should_close(window, value);
}

/* ---------- Pen and touch ----------

   Both arrive through the one `pointer` trampoline as
   (kind, device, id, x, y, pressure, buttons):

     kind     0 = down, 1 = up, 2 = move, 3 = cancel (a touch the platform
              took away, e.g. for a system gesture -- it never gets an up)
     device   1 = pen, 2 = touch
     id       SDL's pen instance id / finger id, unique per device kind
     x, y     window coordinates, the same space mouse events use
     buttons  the DOM's PointerEvent.buttons AFTER this event: 1 = the tip
              (or a finger) is in contact, 2 = the barrel button (the one the
              pen right-clicks with), 4 = its other barrel button, 32 = the
              eraser end is in contact. The DOM uses exactly these bits for a
              pen, which is what lets the UI layer hand them on untouched.

   SDL synthesizes mouse events from both (SDL_PEN_MOUSEID/SDL_TOUCH_MOUSEID)
   and touch events from the pen (SDL_PEN_TOUCHID). Those are dropped in
   haze_sdl_pollEvents: the real event already describes the same contact,
   with the device it came from, so passing the copy on as well would report
   every stroke twice -- once as a pen and once as a mouse that isn't there. */

/* A pen's pressure only arrives on SDL_EVENT_PEN_AXIS, never on the motion
   or touch events that need it, so the latest value per pen is kept here.
   A handful of slots is plenty: this is one per pen in proximity, not per
   event, and an unknown pen just reads 0.5 until its first axis event. */
#define HAZE_SDL_MAX_PENS 8
static struct {
  SDL_PenID id;
  float pressure;
} g_haze_pen_pressure[HAZE_SDL_MAX_PENS];
static int g_haze_pen_pressure_count = 0;

static float *haze_sdl_pen_pressure_slot(SDL_PenID id) {
  for (int i = 0; i < g_haze_pen_pressure_count; i++) {
    if (g_haze_pen_pressure[i].id == id) {
      return &g_haze_pen_pressure[i].pressure;
    }
  }
  int slot = g_haze_pen_pressure_count < HAZE_SDL_MAX_PENS
                 ? g_haze_pen_pressure_count++
                 : HAZE_SDL_MAX_PENS - 1;
  g_haze_pen_pressure[slot].id = id;
  g_haze_pen_pressure[slot].pressure = 0.5f;
  return &g_haze_pen_pressure[slot].pressure;
}

/* An SDL pen button (1 or 2) -> its DOM bit: 2 for the barrel button a pen
   right-clicks with, 4 for its other one. SDL passes on the platform's
   numbering, and the platforms mean different things by it:

   - Linux (Wayland and X11): the number says what the button DOES, not where
     it sits. SDL's 2 (BTN_STYLUS2) is the right click and its 1 (BTN_STYLUS)
     the middle click -- SDL's own mouse emulation turns pen button n into
     mouse button n + 1 -- and the desktop assigns the physical buttons to
     them in its stylus settings. GNOME's default makes the lower barrel
     button the right click, so it arrives as 2. Read the other way round, a
     Wacom pen's barrel button did nothing the UI looks for.
   - Windows and macOS: 1 is the barrel button (PEN_FLAG_BARREL on Windows,
     the lower side button on macOS). */
static int haze_sdl_pen_button_bit(int button) {
#if defined(__linux__) && !defined(__ANDROID__)
  return button == 2 ? 2 : button == 1 ? 4 : 0;
#else
  return button == 1 ? 2 : button == 2 ? 4 : 0;
#endif
}

/* SDL_PenInputFlags -> DOM buttons. The tip is reported as 1 or 32
   depending on which end is down, as in the DOM, rather than as "down" plus
   a separate eraser flag. */
static int haze_sdl_pen_buttons(SDL_PenInputFlags state) {
  int buttons = 0;
  if (state & SDL_PEN_INPUT_DOWN) {
    buttons |= (state & SDL_PEN_INPUT_ERASER_TIP) ? 32 : 1;
  }
  if (state & SDL_PEN_INPUT_BUTTON_1) {
    buttons |= haze_sdl_pen_button_bit(1);
  }
  if (state & SDL_PEN_INPUT_BUTTON_2) {
    buttons |= haze_sdl_pen_button_bit(2);
  }
  return buttons;
}

static void haze_sdl_dispatch_pointer(hzstd_context_t *ctx,
                                      SDL_WindowID windowID, int kind,
                                      int device, int64_t id, float x, float y,
                                      float pressure, int buttons) {
  SDL_Window *window = SDL_GetWindowFromID(windowID);
  if (!window || !g_haze_trampolines.pointer) {
    return;
  }
  void *userdata = haze_sdl_get_window_event_userdata(window);
  if (userdata) {
    g_haze_trampolines.pointer(ctx, userdata, kind, device, id, x, y, pressure,
                               buttons);
  }
}

/* Returns whether the event was a pen event (and so is fully handled). */
static bool haze_sdl_dispatch_pen(hzstd_context_t *ctx, const SDL_Event *event) {
  switch (event->type) {
  case SDL_EVENT_PEN_AXIS:
    if (event->paxis.axis == SDL_PEN_AXIS_PRESSURE) {
      *haze_sdl_pen_pressure_slot(event->paxis.which) = event->paxis.value;
    }
    return true;

  case SDL_EVENT_PEN_MOTION: {
    const SDL_PenMotionEvent *e = &event->pmotion;
    float pressure = *haze_sdl_pen_pressure_slot(e->which);
    int buttons = haze_sdl_pen_buttons(e->pen_state);
    haze_sdl_dispatch_pointer(ctx, e->windowID, 2, 1, (int64_t)e->which, e->x,
                              e->y, buttons & (1 | 32) ? pressure : 0.0f,
                              buttons);
    return true;
  }

  case SDL_EVENT_PEN_DOWN:
  case SDL_EVENT_PEN_UP: {
    const SDL_PenTouchEvent *e = &event->ptouch;
    float pressure = *haze_sdl_pen_pressure_slot(e->which);
    /* Derived from the event's own fields rather than pen_state alone, so
       the tip bit is right even on a backend that updates pen_state only
       after the event: the tip is down exactly when this is a down. */
    int buttons = haze_sdl_pen_buttons(e->pen_state) & ~(1 | 32);
    if (e->down) {
      buttons |= e->eraser ? 32 : 1;
    }
    haze_sdl_dispatch_pointer(ctx, e->windowID, e->down ? 0 : 1, 1,
                              (int64_t)e->which, e->x, e->y,
                              e->down ? pressure : 0.0f, buttons);
    return true;
  }

  /* A barrel button changes the pen's buttons without making or breaking
     contact, which the DOM reports as a move carrying the new buttons -- a
     pointerdown/up is only for the contact itself. */
  case SDL_EVENT_PEN_BUTTON_DOWN:
  case SDL_EVENT_PEN_BUTTON_UP: {
    const SDL_PenButtonEvent *e = &event->pbutton;
    float pressure = *haze_sdl_pen_pressure_slot(e->which);
    int buttons = haze_sdl_pen_buttons(e->pen_state);
    int bit = haze_sdl_pen_button_bit(e->button);
    buttons = e->down ? (buttons | bit) : (buttons & ~bit);
    haze_sdl_dispatch_pointer(ctx, e->windowID, 2, 1, (int64_t)e->which, e->x,
                              e->y, buttons & (1 | 32) ? pressure : 0.0f,
                              buttons);
    return true;
  }

  case SDL_EVENT_PEN_PROXIMITY_IN:
  case SDL_EVENT_PEN_PROXIMITY_OUT:
    return true;

  default:
    return false;
  }
}

/* Returns whether the event was a touch event (and so is fully handled). */
static bool haze_sdl_dispatch_finger(hzstd_context_t *ctx,
                                     const SDL_Event *event) {
  int kind;
  switch (event->type) {
  case SDL_EVENT_FINGER_DOWN:
    kind = 0;
    break;
  case SDL_EVENT_FINGER_UP:
    kind = 1;
    break;
  case SDL_EVENT_FINGER_MOTION:
    kind = 2;
    break;
  case SDL_EVENT_FINGER_CANCELED:
    kind = 3;
    break;
  default:
    return false;
  }

  const SDL_TouchFingerEvent *e = &event->tfinger;
  /* The pen's (and, if enabled, the mouse's) copies of itself -- see above. */
  if (e->touchID == SDL_PEN_TOUCHID || e->touchID == SDL_MOUSE_TOUCHID) {
    return true;
  }
  /* Only a touch SCREEN is a finger on the UI. SDL also reports the fingers on
     an indirect device -- a macOS trackpad, an X11 touchpad driven through
     XInput2 (SDL_TOUCH_DEVICE_INDIRECT_RELATIVE/ABSOLUTE) -- with positions
     normalized to the PAD, not to the window, so passing them on would tap
     and pan at whatever window position the pad's geometry maps to. Those
     devices already drive the pointer and the wheel, which is how they are
     meant to reach the UI. */
  if (SDL_GetTouchDeviceType(e->touchID) != SDL_TOUCH_DEVICE_DIRECT) {
    return true;
  }

  /* Touch positions are normalized to the window, unlike every other
     pointer event; scaled back into window coordinates so a finger and the
     mouse at the same spot report the same position. */
  SDL_Window *window = SDL_GetWindowFromID(e->windowID);
  if (!window) {
    return true;
  }
  int w = 0, h = 0;
  SDL_GetWindowSize(window, &w, &h);
  /* A finger on a custom titlebar is the window's, not the UI's -- on
     Wayland, where nobody else would handle it. See
     haze_sdl_handle_titlebar_touch. */
  if (haze_sdl_handle_titlebar_touch(window, kind, e->fingerID, e->x * (float)w,
                                     e->y * (float)h)) {
    return true;
  }
  haze_sdl_dispatch_pointer(ctx, e->windowID, kind, 2, (int64_t)e->fingerID,
                            e->x * (float)w, e->y * (float)h,
                            kind == 0 || kind == 2 ? e->pressure : 0.0f,
                            kind == 0 || kind == 2 ? 1 : 0);
  return true;
}

static bool haze_sdl_is_synthesized_mouse(SDL_MouseID which) {
  return which == SDL_TOUCH_MOUSEID || which == SDL_PEN_MOUSEID;
}

/* The key a key event names. A letter key is the letter the keyboard LAYOUT
   puts on it, the way every desktop app matches shortcuts: on a German layout
   the key labelled Z is the US Y key, and Ctrl+Z there must still be Ctrl+Z.
   Every other key is the physical key (the scancode), which is what the
   haze Key enum numbers. Exported so it can be tested without a keyboard. */
hzstd_int_t haze_sdl_layout_key(hzstd_int_t scancode, hzstd_int_t keycode)
{
  if (keycode >= 'a' && keycode <= 'z') {
    return SDL_SCANCODE_A + (keycode - 'a');
  }
  return scancode;
}

void haze_sdl_pollEvents(hzstd_context_t *ctx) {
  SDL_Event event;
  while (SDL_PollEvent(&event)) {
    if (haze_sdl_dispatch_pen(ctx, &event) ||
        haze_sdl_dispatch_finger(ctx, &event)) {
      continue;
    }

    if (event.type == SDL_EVENT_QUIT) {
      haze_sdl_should_close_all = true;
      continue;
    }

    if (event.type == SDL_EVENT_WINDOW_CLOSE_REQUESTED) {
      SDL_Window *window = SDL_GetWindowFromID(event.window.windowID);
      if (window) {
        haze_sdl_set_window_should_close(window, true);
      }
      continue;
    }

    /* SDL_EVENT_WINDOW_DISPLAY_SCALE_CHANGED is what fires when a window is
       dragged between two monitors running different scaling factors (e.g. a
       100% external display and a 150% laptop panel). It is deliberately
       listed separately from DISPLAY_CHANGED: the scale can change without
       the window ever moving displays (the user changes the scale in system
       settings while the app is running), and conversely the window can move
       to a different display of the *same* scale. Without this, the app keeps
       rendering at the old DPI until something else happens to resize the
       window, which is what made text blurry after a drag to the other
       monitor -- glyphs stay baked at the previous display's pixel size.

       All four events funnel into the same size-changed latch, which makes
       getWindowState() re-read both the pixel size and the logical size, so
       whichever of the two actually changed is picked up. */
    if (event.type == SDL_EVENT_WINDOW_RESIZED ||
        event.type == SDL_EVENT_WINDOW_PIXEL_SIZE_CHANGED ||
        event.type == SDL_EVENT_WINDOW_DISPLAY_CHANGED ||
        event.type == SDL_EVENT_WINDOW_DISPLAY_SCALE_CHANGED) {
      SDL_Window *window = SDL_GetWindowFromID(event.window.windowID);
      if (window) {
        haze_sdl_set_window_size_changed(window, true);
        if (g_haze_trampolines.resize) {
          void *userdata = haze_sdl_get_window_event_userdata(window);
          if (userdata) {
            int w = 0, h = 0;
            SDL_GetWindowSizeInPixels(window, &w, &h);
            g_haze_trampolines.resize(ctx, userdata, w, h);
          }
        }
      }
      continue;
    }

    if (event.type == SDL_EVENT_KEY_DOWN) {
      SDL_Window *window = SDL_GetWindowFromID(event.key.windowID);
      if (window && g_haze_trampolines.keyDown) {
        void *userdata = haze_sdl_get_window_event_userdata(window);
        if (userdata) {
          g_haze_trampolines.keyDown(ctx, userdata,
                                     (int)haze_sdl_layout_key((hzstd_int_t)event.key.scancode, (hzstd_int_t)event.key.key),
                                     (bool)event.key.repeat);
        }
      }
      continue;
    }

    if (event.type == SDL_EVENT_KEY_UP) {
      SDL_Window *window = SDL_GetWindowFromID(event.key.windowID);
      if (window && g_haze_trampolines.keyUp) {
        void *userdata = haze_sdl_get_window_event_userdata(window);
        if (userdata) {
          g_haze_trampolines.keyUp(ctx, userdata,
                                   (int)haze_sdl_layout_key((hzstd_int_t)event.key.scancode, (hzstd_int_t)event.key.key),
                                   (bool)event.key.repeat);
        }
      }
      continue;
    }

    if (event.type == SDL_EVENT_MOUSE_MOTION) {
      if (haze_sdl_is_synthesized_mouse(event.motion.which)) {
        continue;
      }
      SDL_Window *window = SDL_GetWindowFromID(event.motion.windowID);
      if (window && g_haze_trampolines.mouseMove) {
        void *userdata = haze_sdl_get_window_event_userdata(window);
        if (userdata) {
          g_haze_trampolines.mouseMove(ctx, userdata, event.motion.x,
                                       event.motion.y);
        }
      }
      continue;
    }

    if (event.type == SDL_EVENT_MOUSE_BUTTON_DOWN) {
      SDL_Window *window = SDL_GetWindowFromID(event.button.windowID);
      /* A press on the titlebar belongs to the window, not to the UI -- see
         haze_sdl_handle_titlebar_event. On backends where SDL answers
         DRAGGABLE this never fires, because SDL swallowed the press first. */
      if (haze_sdl_handle_titlebar_event(window, &event, true)) {
        continue;
      }
      if (haze_sdl_is_synthesized_mouse(event.button.which)) {
        continue;
      }
      if (window && g_haze_trampolines.mouseDown) {
        void *userdata = haze_sdl_get_window_event_userdata(window);
        if (userdata) {
          /* SDL buttons: 1=left, 2=middle, 3=right → map to 0/1/2 */
          int btn = (int)event.button.button - 1;
          g_haze_trampolines.mouseDown(ctx, userdata, btn, event.button.x,
                                       event.button.y);
        }
      }
      continue;
    }

    if (event.type == SDL_EVENT_MOUSE_BUTTON_UP) {
      SDL_Window *window = SDL_GetWindowFromID(event.button.windowID);
      if (haze_sdl_handle_titlebar_event(window, &event, false)) {
        continue;
      }
      if (haze_sdl_is_synthesized_mouse(event.button.which)) {
        continue;
      }
      if (window && g_haze_trampolines.mouseUp) {
        void *userdata = haze_sdl_get_window_event_userdata(window);
        if (userdata) {
          int btn = (int)event.button.button - 1;
          g_haze_trampolines.mouseUp(ctx, userdata, btn, event.button.x,
                                     event.button.y);
        }
      }
      continue;
    }

    if (event.type == SDL_EVENT_TEXT_INPUT) {
      SDL_Window *window = SDL_GetWindowFromID(event.text.windowID);
      if (window && g_haze_trampolines.textInput) {
        void *userdata = haze_sdl_get_window_event_userdata(window);
        if (userdata) {
          g_haze_trampolines.textInput(ctx, userdata, event.text.text);
        }
      }
      continue;
    }

    if (event.type == SDL_EVENT_MOUSE_WHEEL) {
      if (haze_sdl_is_synthesized_mouse(event.wheel.which)) {
        continue;
      }
      SDL_Window *window = SDL_GetWindowFromID(event.wheel.windowID);
      if (window && g_haze_trampolines.mouseWheel) {
        void *userdata = haze_sdl_get_window_event_userdata(window);
        if (userdata) {
          g_haze_trampolines.mouseWheel(ctx, userdata, event.wheel.x,
                                        event.wheel.y, event.wheel.mouse_x,
                                        event.wheel.mouse_y);
        }
      }
      continue;
    }
  }

  /* A finger resting on a custom titlebar becomes a long press with no event
     to say so. */
  haze_sdl_titlebar_touch_tick();
}

bool haze_sdl_consumeWindowSizeChanged(SDL_Window *window) {
  if (!window) {
    return false;
  }

  SDL_PropertiesID props = SDL_GetWindowProperties(window);
  if (!props) {
    return false;
  }

  bool changed =
      SDL_GetBooleanProperty(props, HAZE_SDL_SIZE_CHANGED_PROPERTY, false);
  if (changed) {
    SDL_SetBooleanProperty(props, HAZE_SDL_SIZE_CHANGED_PROPERTY, false);
  }
  return changed;
}

// Is this window the one the user is working in -- the OS focus?
//
// Polled rather than pushed: SDL delivers FOCUS_GAINED/FOCUS_LOST as
// events, but every consumer of this only ever wants the current state
// once a frame, and a flag read straight off the window costs nothing
// while an extra event trampoline would have to be registered, dispatched
// and queued for a value that is already sitting there.
//
// On Wayland that is the compositor's xdg_toplevel "activated" state, not
// the keyboard focus SDL_WINDOW_INPUT_FOCUS follows -- the same answer GTK,
// Qt and Chromium go by. GNOME holds the keyboard itself while one of its
// menus closes and during an interactive move, so a window it has just
// activated from the tray menu, or one the user is dragging, can be without
// the keyboard while it is plainly the window in use. (SDL reports the state
// only through the wayland-activated patch.)
bool haze_sdl_windowHasFocus(SDL_Window *window) {
  if (!window) {
    return false;
  }

  if (haze_sdl_video_is_wayland()) {
    return SDL_GetBooleanProperty(SDL_GetWindowProperties(window),
                                  SDL_PROP_WINDOW_WAYLAND_ACTIVATED_BOOLEAN,
                                  false);
  }
  return (SDL_GetWindowFlags(window) & SDL_WINDOW_INPUT_FOCUS) != 0;
}

// Is the pointer over this window right now?
//
// Polled rather than pushed, exactly like haze_sdl_windowHasFocus above and
// for the same reason. SDL_GetMouseFocus() is NULL whenever the pointer is
// outside every window of this process, which is precisely the state the UI
// needs in order to stop claiming something is hovered: a window's last known
// pointer position keeps pointing at whatever the pointer left through, so
// "where was it last" cannot answer "is it here".
bool haze_sdl_windowHasMouseFocus(SDL_Window *window) {
  if (!window) {
    return false;
  }
  return SDL_GetMouseFocus() == window;
}

/* Text entry on or off for this window -- see Window.setTextInputActive.
   Checked first so a repeated call is free: starting text input again is not
   a no-op on every backend (it re-sends the input-method state, and on some
   re-requests the on-screen keyboard). */
void haze_sdl_setTextInputActive(SDL_Window *window, bool active) {
  if (!window || SDL_TextInputActive(window) == active) {
    return;
  }
  if (active) {
    SDL_StartTextInput(window);
  } else {
    SDL_StopTextInput(window);
  }
}

bool haze_sdl_makeContextCurrent(SDL_Window *window) {
  SDL_GLContext context = haze_sdl_get_window_gl_context(window);
  if (!context) {
    return false;
  }

  return SDL_GL_MakeCurrent(window, context);
}

void haze_sdl_swapBuffers(SDL_Window *window) {
  if (window) {
    SDL_GL_SwapWindow(window);
  }
}

bool haze_sdl_swapInterval(int interval) {
  return SDL_GL_SetSwapInterval(interval);
}

void *haze_sdl_getProcAddress(const char *procname) {
  return SDL_GL_GetProcAddress(procname);
}

double haze_sdl_getTime(void) {
  return (double)SDL_GetTicksNS() / 1000000000.0;
}

/* Block until an event arrives or timeoutMs elapses, WITHOUT consuming
   anything. SDL_WaitEventTimeout(NULL, ...) pumps and waits but leaves the
   event in the queue, so the haze_sdl_pollEvents() that follows still sees
   every event, in order -- passing a real SDL_Event* here would silently eat
   one event per idle tick.

   This is what paces the loop on a frame the renderer SKIPPED. Normally the
   pacing comes from the blocking swapchain acquire inside the renderer's
   commit (FIFO/vsync), and a skipped frame never acquires -- without this the
   loop would spin at 100% CPU doing nothing. Waiting rather than sleeping is
   what keeps input latency at zero: a click wakes this immediately instead of
   waiting out the remainder of a sleep. */
void haze_sdl_waitEventTimeout(int32_t timeoutMs) {
  SDL_WaitEventTimeout(NULL, timeoutMs);
}
/* ---------- Clipboard ----------

   SDL_GetClipboardText returns a buffer the CALLER owns and must SDL_free;
   unlike SDL_GetError's static string, handing it straight to Haze as a
   borrowed str would leak it on every read. Copy into GC-owned memory and
   release SDL's copy here, so the Haze side gets an ordinary owned str with
   no free obligation. SDL returns "" (never NULL) when the clipboard is
   empty or holds non-text, which maps to an empty str. */
hzstd_str_t haze_sdl_getClipboardText(void) {
  char *text = SDL_GetClipboardText();
  if (!text) {
    return hzstd_cstr_dup("");
  }
  // SDL hands out UTF-8; should a program put anything else there, what is
  // not UTF-8 becomes U+FFFD rather than a str that is not text.
  hzstd_str_t owned = hzstd_str_from_shown_cstr(hzstd_make_heap_allocator(), text);
  SDL_free(text);
  // Clipboard text reads like a text file (clipboard.readText does the
  // same): CRLF and a lone CR become LF, a leading byte order mark goes. The
  // result is `owned` itself or a view into it when nothing changes.
  return hzstd_text_decode(hzstd_make_heap_allocator(), owned.data, owned.length, true, true, false).text;
}

/* Takes a Haze str (pointer + length, NOT null-terminated) rather than a
   ccstr, so callers can pass ordinary runtime strings; SDL needs a C
   string, so null-terminate into a temporary here and free it after. */
bool haze_sdl_setClipboardText(hzstd_str_t text) {
  if (text.length == 0) {
    return SDL_SetClipboardText("");
  }
  /* GC-owned (BDWGC); there is no free-side API and none is needed --
     SDL_SetClipboardText copies the text, so the collector may reclaim
     this the moment the call returns. */
  char *terminated = hzstd_cstr_from_str(hzstd_make_heap_allocator(), text);
  return SDL_SetClipboardText(terminated);
}

/* ---------- Mouse cursors ----------

   Cursor objects are created ONCE and cached: SDL_CreateSystemCursor
   allocates, and the cursor handed to SDL_SetCursor must stay alive for as
   long as it is in use, so creating one per frame would both leak and churn
   the platform's cursor handle. The cache is indexed by the same integer
   ui_styling.Cursor uses -- the Haze side casts its enum straight to an int
   and the mapping to SDL_SystemCursor happens here, in one table.

   haze_sdl_setCursor is called every frame with whatever cursor the element
   under the pointer asks for, so it early-outs when nothing changed: SDL's
   own SDL_SetCursor is not guaranteed to be free, and on some backends it
   round-trips to the display server. */

#define HAZE_SDL_CURSOR_COUNT 12

static SDL_Cursor *g_haze_cursors[HAZE_SDL_CURSOR_COUNT] = {NULL};
static int g_haze_current_cursor = -1;

/* Index order MUST match ui_styling.Cursor's member order. */
static SDL_SystemCursor haze_sdl_system_cursor_for(int index) {
  switch (index) {
  case 0:
    return SDL_SYSTEM_CURSOR_DEFAULT;
  case 1:
    return SDL_SYSTEM_CURSOR_POINTER;
  case 2:
    return SDL_SYSTEM_CURSOR_TEXT;
  case 3:
    return SDL_SYSTEM_CURSOR_WAIT;
  case 4:
    return SDL_SYSTEM_CURSOR_PROGRESS;
  case 5:
    return SDL_SYSTEM_CURSOR_CROSSHAIR;
  case 6:
    return SDL_SYSTEM_CURSOR_MOVE;
  case 7:
    return SDL_SYSTEM_CURSOR_NOT_ALLOWED;
  case 8:
    return SDL_SYSTEM_CURSOR_NS_RESIZE;
  case 9:
    return SDL_SYSTEM_CURSOR_EW_RESIZE;
  case 10:
    return SDL_SYSTEM_CURSOR_NWSE_RESIZE;
  case 11:
    return SDL_SYSTEM_CURSOR_NESW_RESIZE;
  default:
    return SDL_SYSTEM_CURSOR_DEFAULT;
  }
}

void haze_sdl_setCursor(int index) {
  if (index < 0 || index >= HAZE_SDL_CURSOR_COUNT) {
    index = 0;
  }
  if (index == g_haze_current_cursor) {
    return;
  }

  if (!g_haze_cursors[index]) {
    g_haze_cursors[index] =
        SDL_CreateSystemCursor(haze_sdl_system_cursor_for(index));
    /* Creation can fail (a platform without that shape). Leave the current
       cursor alone rather than forcing the arrow -- and don't retry every
       frame by marking this index as handled. */
    if (!g_haze_cursors[index]) {
      g_haze_current_cursor = index;
      return;
    }
  }

  SDL_SetCursor(g_haze_cursors[index]);
  g_haze_current_cursor = index;
}

static int g_haze_tray_clicked = -1;
/* Atomic: on Linux the hotkey arrives on the portal thread below. */
static SDL_AtomicInt g_haze_hotkey_pressed;

static void haze_sdl_wake(void) {
  SDL_Event event;
  SDL_zero(event);
  event.type = SDL_EVENT_USER;
  SDL_PushEvent(&event);
}

static void SDLCALL haze_sdl_tray_entry_clicked(void *userdata,
                                                SDL_TrayEntry *entry) {
  (void)entry;
  g_haze_tray_clicked = (int)(intptr_t)userdata;
  haze_sdl_wake();
}

/* Clicks on the tray icon itself, in the order they came, until the program
   takes them: two clicks between two frames are two clicks. The values are
   the Haze TrayClick members. SDL calls the click callbacks on the main
   thread, from the event pump (and on Linux not at all: there a click always
   opens the menu). One queue for the program: with two trays, their clicks
   would mix (no program has two). */
#define HAZE_TRAY_ICON_CLICKS_MAX 64
static int g_haze_tray_icon_clicks[HAZE_TRAY_ICON_CLICKS_MAX];
static int g_haze_tray_icon_click_first = 0;
static int g_haze_tray_icon_click_count = 0;

static void haze_sdl_push_tray_icon_click(int click) {
  if (g_haze_tray_icon_click_count == HAZE_TRAY_ICON_CLICKS_MAX) {
    SDL_Log("haze: more than %d tray icon clicks were never taken; dropping "
            "this one",
            HAZE_TRAY_ICON_CLICKS_MAX);
    return;
  }
  int slot = (g_haze_tray_icon_click_first + g_haze_tray_icon_click_count) %
             HAZE_TRAY_ICON_CLICKS_MAX;
  g_haze_tray_icon_clicks[slot] = click;
  g_haze_tray_icon_click_count++;
  haze_sdl_wake();
}

/* A left click is the program's alone: it never opens the menu. */
static bool SDLCALL haze_sdl_tray_left_clicked(void *userdata, SDL_Tray *tray) {
  (void)userdata;
  (void)tray;
  haze_sdl_push_tray_icon_click(0);
  return false;
}

/* A right click opens the menu when the tray has one with entries. */
static bool SDLCALL haze_sdl_tray_right_clicked(void *userdata,
                                                SDL_Tray *tray) {
  (void)userdata;
  haze_sdl_push_tray_icon_click(1);
  int entries = 0;
  SDL_TrayMenu *menu = SDL_GetTrayMenu(tray);
  if (menu) {
    SDL_GetTrayEntries(menu, &entries);
  }
  return entries > 0;
}

static bool SDLCALL haze_sdl_tray_middle_clicked(void *userdata,
                                                 SDL_Tray *tray) {
  (void)userdata;
  (void)tray;
  haze_sdl_push_tray_icon_click(2);
  return false;
}

SDL_Tray *haze_sdl_createTray(void *pixels, hzstd_int_t width,
                              hzstd_int_t height, hzstd_str_t tooltip) {
  SDL_PropertiesID props = SDL_CreateProperties();
  if (!props) {
    return NULL;
  }
  SDL_Surface *icon =
      SDL_CreateSurfaceFrom((int)width, (int)height, SDL_PIXELFORMAT_RGBA32,
                            pixels, (int)width * 4);
  SDL_SetPointerProperty(props, SDL_PROP_TRAY_CREATE_ICON_POINTER, icon);
  SDL_SetStringProperty(props, SDL_PROP_TRAY_CREATE_TOOLTIP_STRING,
                        HZSTD_CSTR(tooltip));
  SDL_SetPointerProperty(props, SDL_PROP_TRAY_CREATE_LEFTCLICK_CALLBACK_POINTER,
                         (void *)haze_sdl_tray_left_clicked);
  SDL_SetPointerProperty(props,
                         SDL_PROP_TRAY_CREATE_RIGHTCLICK_CALLBACK_POINTER,
                         (void *)haze_sdl_tray_right_clicked);
  SDL_SetPointerProperty(props,
                         SDL_PROP_TRAY_CREATE_MIDDLECLICK_CALLBACK_POINTER,
                         (void *)haze_sdl_tray_middle_clicked);
  SDL_Tray *tray = SDL_CreateTrayWithProperties(props);
  SDL_DestroyProperties(props);
  SDL_DestroySurface(icon);
  if (tray) {
    SDL_CreateTrayMenu(tray);
  }
  return tray;
}

hzstd_int_t haze_sdl_takeTrayIconClick(void) {
  if (g_haze_tray_icon_click_count == 0) {
    return -1;
  }
  int click = g_haze_tray_icon_clicks[g_haze_tray_icon_click_first];
  g_haze_tray_icon_click_first =
      (g_haze_tray_icon_click_first + 1) % HAZE_TRAY_ICON_CLICKS_MAX;
  g_haze_tray_icon_click_count--;
  return click;
}

void haze_sdl_setTrayIcon(SDL_Tray *tray, void *pixels, hzstd_int_t width,
                          hzstd_int_t height) {
  SDL_Surface *icon =
      SDL_CreateSurfaceFrom((int)width, (int)height, SDL_PIXELFORMAT_RGBA32,
                            pixels, (int)width * 4);
  SDL_SetTrayIcon(tray, icon);
  SDL_DestroySurface(icon);
}

void haze_sdl_setTrayTooltip(SDL_Tray *tray, hzstd_str_t tooltip) {
  SDL_SetTrayTooltip(tray, HZSTD_CSTR(tooltip));
}

hzstd_int_t haze_sdl_addTrayEntry(SDL_Tray *tray, hzstd_str_t label) {
  SDL_TrayMenu *menu = SDL_GetTrayMenu(tray);
  int index = 0;
  SDL_GetTrayEntries(menu, &index);
  SDL_TrayEntry *entry = SDL_InsertTrayEntryAt(menu, -1, HZSTD_CSTR(label),
                                               SDL_TRAYENTRY_BUTTON);
  SDL_SetTrayEntryCallback(entry, haze_sdl_tray_entry_clicked,
                           (void *)(intptr_t)index);
  return index;
}

/* Separators take an index too, so an entry's index stays its position. */
void haze_sdl_addTraySeparator(SDL_Tray *tray) {
  SDL_InsertTrayEntryAt(SDL_GetTrayMenu(tray), -1, NULL, 0);
}

/* Null when the menu has no entry `index`: the Haze side panics then. */
static SDL_TrayEntry *haze_sdl_tray_entry_at(SDL_Tray *tray,
                                             hzstd_int_t index) {
  int count = 0;
  const SDL_TrayEntry **entries =
      SDL_GetTrayEntries(SDL_GetTrayMenu(tray), &count);
  if (index < 0 || index >= count) {
    return NULL;
  }
  return (SDL_TrayEntry *)entries[index];
}

bool haze_sdl_setTrayEntryLabel(SDL_Tray *tray, hzstd_int_t index,
                                hzstd_str_t label) {
  SDL_TrayEntry *entry = haze_sdl_tray_entry_at(tray, index);
  if (!entry) {
    return false;
  }
  SDL_SetTrayEntryLabel(entry, HZSTD_CSTR(label));
  return true;
}

bool haze_sdl_setTrayEntryEnabled(SDL_Tray *tray, hzstd_int_t index,
                                  bool enabled) {
  SDL_TrayEntry *entry = haze_sdl_tray_entry_at(tray, index);
  if (!entry) {
    return false;
  }
  SDL_SetTrayEntryEnabled(entry, enabled);
  return true;
}

hzstd_int_t haze_sdl_takeTrayClick(void) {
  int clicked = g_haze_tray_clicked;
  g_haze_tray_clicked = -1;
  return clicked;
}

void haze_sdl_destroyTray(SDL_Tray *tray) { SDL_DestroyTray(tray); }

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>

static bool SDLCALL haze_sdl_hotkey_hook(void *userdata, MSG *msg) {
  (void)userdata;
  if (msg->message == WM_HOTKEY) {
    SDL_SetAtomicInt(&g_haze_hotkey_pressed, 1);
    haze_sdl_wake();
    return false;
  }
  return true;
}

bool haze_sdl_registerGlobalHotkey(int modifiers, int scancode,
                                  hzstd_str_t description) {
  (void)description;
  SDL_Keycode key = SDL_GetKeyFromScancode((SDL_Scancode)scancode,
                                           SDL_KMOD_NONE, false);
  UINT vk = 0;
  if (key >= 'a' && key <= 'z') {
    vk = (UINT)(key - 'a' + 'A');
  } else if ((key >= '0' && key <= '9') || key == SDLK_SPACE) {
    vk = (UINT)key;
  } else {
    return false;
  }
  UINT mods = MOD_NOREPEAT;
  if (modifiers & 1)
    mods |= MOD_SHIFT;
  if (modifiers & 2)
    mods |= MOD_CONTROL;
  if (modifiers & 4)
    mods |= MOD_ALT;
  if (modifiers & 8)
    mods |= MOD_WIN;
  SDL_SetWindowsMessageHook(haze_sdl_hotkey_hook, NULL);
  return RegisterHotKey(NULL, 1, mods, vk) != 0;
}
#elif defined(HAZE_SDL_WAYLAND)
/* ---------- Global hotkey on Linux: the GlobalShortcuts portal ----------

   Neither Wayland nor a sandbox lets a client grab a key for the whole
   desktop. The way to get one is org.freedesktop.portal.GlobalShortcuts: the
   application describes the shortcut and suggests a key, the desktop asks
   the user to approve it (GNOME shows a dialog the first time, and the
   actual key can be changed in Settings), and from then on presses arrive as
   the portal's Activated signal.

   Talking D-Bus needs a client library, and libgio is the one every desktop
   already has -- SDL's own tray dlopens GTK, which sits on it. It is dlopened
   here too rather than linked, so a machine without it builds and runs
   exactly as before, just without the hotkey.

   The conversation runs on a thread of its own with its own GMainContext: the
   portal may have to be started on the first call, and the main thread must
   never wait on that. The thread only sets the pressed flag and wakes the
   event loop; the application picks it up with haze_sdl_takeGlobalHotkey.

   The portal credits a request to whichever application it thinks the
   process belongs to, which for anything started from a terminal is the
   terminal. So the connection is a private one, and its first call registers
   the [app] appId the compiler emits as hzstd_app_id (the registry refuses
   it once any other portal call has been made on the connection, and GTK
   makes those on the shared one). Registration needs the appId's desktop
   entry to be installed; without one the request goes out unregistered. */
#include <dlfcn.h>

/* Weak: defined by every executable's generated main, but a link without
   one must not fail just because this module is in it. */
extern const char *const hzstd_app_id __attribute__((weak));

typedef struct _GDBusConnection GDBusConnection;
typedef struct _GVariant GVariant;
typedef struct _GMainContext GMainContext;
typedef struct _GMainLoop GMainLoop;
typedef struct {
  uint32_t domain;
  int code;
  char *message;
} GError;
typedef void (*haze_gdbus_signal_cb)(GDBusConnection *, const char *,
                                     const char *, const char *, const char *,
                                     GVariant *, void *);

static struct {
  char *(*address_get_for_bus_sync)(int, void *, GError **);
  GDBusConnection *(*connection_new_for_address_sync)(const char *, int,
                                                      void *, void *,
                                                      GError **);
  void (*free)(void *);
  const char *(*get_unique_name)(GDBusConnection *);
  GVariant *(*call_sync)(GDBusConnection *, const char *, const char *,
                         const char *, const char *, GVariant *, const void *,
                         int, int, void *, GError **);
  unsigned (*signal_subscribe)(GDBusConnection *, const char *, const char *,
                               const char *, const char *, const char *, int,
                               haze_gdbus_signal_cb, void *, void (*)(void *));
  GVariant *(*variant_new_parsed)(const char *, ...);
  void (*variant_get)(GVariant *, const char *, ...);
  void (*variant_get_child)(GVariant *, size_t, const char *, ...);
  int (*variant_lookup)(GVariant *, const char *, const char *, ...);
  size_t (*variant_n_children)(GVariant *);
  void (*variant_unref)(GVariant *);
  void (*error_free)(GError *);
  GMainContext *(*main_context_new)(void);
  void (*main_context_push_thread_default)(GMainContext *);
  GMainLoop *(*main_loop_new)(GMainContext *, int);
  void (*main_loop_run)(GMainLoop *);
  void (*main_loop_quit)(GMainLoop *);
} g_haze_gio;

#define HAZE_PORTAL_BUS "org.freedesktop.portal.Desktop"
#define HAZE_PORTAL_PATH "/org/freedesktop/portal/desktop"
#define HAZE_PORTAL_SHORTCUTS "org.freedesktop.portal.GlobalShortcuts"
#define HAZE_SHORTCUT_ID "toggle"

static struct {
  GDBusConnection *bus;
  GMainLoop *loop;
  /* The pending org.freedesktop.portal.Request: 0 waiting for the session,
     1 waiting for the bind, 2 waiting for the list of what is bound, 3 none
     -- only listening for Activated from then on. */
  int stage;
  char request[256];
  char session[256];
  char description[256];
  char trigger[64];
} g_haze_shortcuts;

static bool haze_gio_load(void) {
  static int loaded = -1;
  if (loaded >= 0) {
    return loaded == 1;
  }
  loaded = 0;
  void *lib = dlopen("libgio-2.0.so.0", RTLD_NOW | RTLD_LOCAL);
  if (!lib) {
    return false;
  }
#define HAZE_GIO_SYM(field, name)                                              \
  if (!(*(void **)&g_haze_gio.field = dlsym(lib, name)))                       \
    return false;
  HAZE_GIO_SYM(address_get_for_bus_sync, "g_dbus_address_get_for_bus_sync")
  HAZE_GIO_SYM(connection_new_for_address_sync,
               "g_dbus_connection_new_for_address_sync")
  HAZE_GIO_SYM(free, "g_free")
  HAZE_GIO_SYM(get_unique_name, "g_dbus_connection_get_unique_name")
  HAZE_GIO_SYM(call_sync, "g_dbus_connection_call_sync")
  HAZE_GIO_SYM(signal_subscribe, "g_dbus_connection_signal_subscribe")
  HAZE_GIO_SYM(variant_new_parsed, "g_variant_new_parsed")
  HAZE_GIO_SYM(variant_get, "g_variant_get")
  HAZE_GIO_SYM(variant_get_child, "g_variant_get_child")
  HAZE_GIO_SYM(variant_lookup, "g_variant_lookup")
  HAZE_GIO_SYM(variant_n_children, "g_variant_n_children")
  HAZE_GIO_SYM(variant_unref, "g_variant_unref")
  HAZE_GIO_SYM(error_free, "g_error_free")
  HAZE_GIO_SYM(main_context_new, "g_main_context_new")
  HAZE_GIO_SYM(main_context_push_thread_default,
               "g_main_context_push_thread_default")
  HAZE_GIO_SYM(main_loop_new, "g_main_loop_new")
  HAZE_GIO_SYM(main_loop_run, "g_main_loop_run")
  HAZE_GIO_SYM(main_loop_quit, "g_main_loop_quit")
#undef HAZE_GIO_SYM
  loaded = 1;
  return true;
}

/* Calls a portal method that answers with a Request object path, and records
   that path: the outcome arrives later as that Request's Response signal. */
static bool haze_portal_request(const char *method, GVariant *params) {
  GError *error = NULL;
  GVariant *reply = g_haze_gio.call_sync(
      g_haze_shortcuts.bus, HAZE_PORTAL_BUS, HAZE_PORTAL_PATH,
      HAZE_PORTAL_SHORTCUTS, method, params, NULL, 0, -1, NULL, &error);
  if (!reply) {
    SDL_Log("Global shortcut: %s failed: %s", method,
            error ? error->message : "unknown error");
    if (error) {
      g_haze_gio.error_free(error);
    }
    return false;
  }
  const char *path = NULL;
  g_haze_gio.variant_get(reply, "(&o)", &path);
  SDL_strlcpy(g_haze_shortcuts.request, path, sizeof g_haze_shortcuts.request);
  g_haze_gio.variant_unref(reply);
  return true;
}

static void haze_portal_on_response(GDBusConnection *bus, const char *sender,
                                    const char *path, const char *iface,
                                    const char *signal, GVariant *params,
                                    void *userdata) {
  (void)bus;
  (void)sender;
  (void)iface;
  (void)signal;
  (void)userdata;
  if (SDL_strcmp(path, g_haze_shortcuts.request) != 0) {
    return;
  }
  uint32_t response = 2;
  GVariant *results = NULL;
  g_haze_gio.variant_get(params, "(u@a{sv})", &response, &results);

  if (g_haze_shortcuts.stage == 0) {
    const char *session = NULL;
    bool ok = response == 0 &&
              g_haze_gio.variant_lookup(results, "session_handle", "&s",
                                        &session);
    if (ok) {
      SDL_strlcpy(g_haze_shortcuts.session, session,
                  sizeof g_haze_shortcuts.session);
      g_haze_shortcuts.stage = 1;
      ok = haze_portal_request(
          "BindShortcuts",
          g_haze_gio.variant_new_parsed(
              "(%o, [(%s, {'description': <%s>, 'preferred_trigger': <%s>})], "
              "%s, {'handle_token': <%s>})",
              g_haze_shortcuts.session, HAZE_SHORTCUT_ID,
              g_haze_shortcuts.description, g_haze_shortcuts.trigger, "",
              "haze_bind"));
    } else {
      SDL_Log("Global shortcut: the portal gave no session (response %u)",
              (unsigned)response);
    }
    if (!ok) {
      /* No session, so nothing can ever be activated. */
      g_haze_gio.main_loop_quit(g_haze_shortcuts.loop);
    }
  } else if (g_haze_shortcuts.stage == 1) {
    /* Whatever the bind answered, the session stands, and Activated is
       listened for as long as it does: a shortcut that was declined is simply
       never pressed. The answer is not the truth to act on anyway --
       xdg-desktop-portal-gnome before 49 answers a bind that succeeded with
       2, "failed" (its 27511907) -- so what is actually bound is asked for
       instead, and only that decides whether there is anything to report. */
    g_haze_shortcuts.stage = 2;
    if (!haze_portal_request(
            "ListShortcuts",
            g_haze_gio.variant_new_parsed("(%o, {'handle_token': <%s>})",
                                          g_haze_shortcuts.session,
                                          "haze_list"))) {
      g_haze_shortcuts.stage = 3;
    }
  } else if (g_haze_shortcuts.stage == 2) {
    g_haze_shortcuts.stage = 3;
    GVariant *bound = NULL;
    if (response != 0 ||
        !g_haze_gio.variant_lookup(results, "shortcuts", "@a(sa{sv})",
                                   &bound) ||
        g_haze_gio.variant_n_children(bound) == 0) {
      SDL_Log("Global shortcut: not bound -- declined in the desktop's "
              "dialog, or unassigned in its keyboard settings");
    }
    if (bound) {
      g_haze_gio.variant_unref(bound);
    }
  }
  if (results) {
    g_haze_gio.variant_unref(results);
  }
}

static void haze_portal_on_activated(GDBusConnection *bus, const char *sender,
                                     const char *path, const char *iface,
                                     const char *signal, GVariant *params,
                                     void *userdata) {
  (void)bus;
  (void)sender;
  (void)path;
  (void)iface;
  (void)signal;
  (void)userdata;
  const char *session = NULL;
  const char *id = NULL;
  g_haze_gio.variant_get_child(params, 0, "&o", &session);
  g_haze_gio.variant_get_child(params, 1, "&s", &id);
  if (session && id &&
      SDL_strcmp(session, g_haze_shortcuts.session) == 0 &&
      SDL_strcmp(id, HAZE_SHORTCUT_ID) == 0) {
    SDL_SetAtomicInt(&g_haze_hotkey_pressed, 1);
    haze_sdl_wake();
  }
}

static int SDLCALL haze_portal_thread(void *userdata) {
  (void)userdata;
  GMainContext *context = g_haze_gio.main_context_new();
  /* Signal callbacks are dispatched on the context that was the thread
     default when they were subscribed -- this thread's, not the main one's. */
  g_haze_gio.main_context_push_thread_default(context);
  g_haze_shortcuts.loop = g_haze_gio.main_loop_new(context, 0);

  GError *error = NULL;
  char *address = g_haze_gio.address_get_for_bus_sync(
      2 /* G_BUS_TYPE_SESSION */, NULL, &error);
  if (address) {
    g_haze_shortcuts.bus = g_haze_gio.connection_new_for_address_sync(
        address,
        1 /* AUTHENTICATION_CLIENT */ | 8 /* MESSAGE_BUS_CONNECTION */, NULL,
        NULL, &error);
    g_haze_gio.free(address);
  }
  if (!g_haze_shortcuts.bus) {
    SDL_Log("Global shortcut: no session bus: %s",
            error ? error->message : "unknown error");
    if (error) {
      g_haze_gio.error_free(error);
    }
    return 0;
  }

  if (&hzstd_app_id && hzstd_app_id) {
    GVariant *reply = g_haze_gio.call_sync(
        g_haze_shortcuts.bus, HAZE_PORTAL_BUS, HAZE_PORTAL_PATH,
        "org.freedesktop.host.portal.Registry", "Register",
        g_haze_gio.variant_new_parsed("(%s, @a{sv} {})", hzstd_app_id), NULL,
        0, -1, NULL, &error);
    if (reply) {
      g_haze_gio.variant_unref(reply);
    } else if (error) {
      g_haze_gio.error_free(error);
      error = NULL;
    }
  }
  g_haze_gio.signal_subscribe(
      g_haze_shortcuts.bus, HAZE_PORTAL_BUS, "org.freedesktop.portal.Request",
      "Response", NULL, NULL, 0, haze_portal_on_response, NULL, NULL);
  g_haze_gio.signal_subscribe(g_haze_shortcuts.bus, HAZE_PORTAL_BUS,
                              HAZE_PORTAL_SHORTCUTS, "Activated",
                              HAZE_PORTAL_PATH, NULL, 0,
                              haze_portal_on_activated, NULL, NULL);
  if (!haze_portal_request(
          "CreateSession",
          g_haze_gio.variant_new_parsed(
              "({'handle_token': <%s>, 'session_handle_token': <%s>},)",
              "haze_session", "haze_session"))) {
    return 0;
  }
  g_haze_gio.main_loop_run(g_haze_shortcuts.loop);
  return 0;
}

/* The XDG shortcut syntax the portal's preferred_trigger takes: modifiers
   CTRL/ALT/SHIFT/LOGO joined by '+', then an xkb key name. The same keys
   the Windows path accepts. */
static bool haze_portal_trigger(int modifiers, int scancode, char *out,
                                size_t size) {
  SDL_Keycode key = SDL_GetKeyFromScancode((SDL_Scancode)scancode,
                                           SDL_KMOD_NONE, false);
  char name[16];
  if ((key >= 'a' && key <= 'z') || (key >= '0' && key <= '9')) {
    name[0] = (char)key;
    name[1] = 0;
  } else if (key == SDLK_SPACE) {
    SDL_strlcpy(name, "space", sizeof name);
  } else {
    return false;
  }
  SDL_snprintf(out, size, "%s%s%s%s%s", (modifiers & 2) ? "CTRL+" : "",
               (modifiers & 4) ? "ALT+" : "", (modifiers & 1) ? "SHIFT+" : "",
               (modifiers & 8) ? "LOGO+" : "", name);
  return true;
}

/* Starts asking for the shortcut and returns at once; true means the request
   is under way, not that the user has approved it yet. */
bool haze_sdl_registerGlobalHotkey(int modifiers, int scancode,
                                   hzstd_str_t description) {
  static bool started = false;
  if (started || !haze_gio_load()) {
    return false;
  }
  if (!haze_portal_trigger(modifiers, scancode, g_haze_shortcuts.trigger,
                           sizeof g_haze_shortcuts.trigger)) {
    return false;
  }
  size_t length = (size_t)description.length;
  if (length >= sizeof g_haze_shortcuts.description) {
    length = sizeof g_haze_shortcuts.description - 1;
  }
  SDL_memcpy(g_haze_shortcuts.description, description.data, length);
  g_haze_shortcuts.description[length] = 0;

  SDL_Thread *thread =
      SDL_CreateThread(haze_portal_thread, "haze-global-shortcuts", NULL);
  if (!thread) {
    return false;
  }
  SDL_DetachThread(thread);
  started = true;
  return true;
}
#else
bool haze_sdl_registerGlobalHotkey(int modifiers, int scancode,
                                   hzstd_str_t description) {
  (void)modifiers;
  (void)scancode;
  (void)description;
  return false;
}
#endif

bool haze_sdl_takeGlobalHotkey(void) {
  return SDL_SetAtomicInt(&g_haze_hotkey_pressed, 0) != 0;
}

typedef struct {
  // False when the folder's path is not UTF-8 text; path is empty then.
  bool isText;
  hzstd_str_t path;
} haze_sdl_pref_path_t;

haze_sdl_pref_path_t haze_sdl_getPrefPath(hzstd_str_t org, hzstd_str_t app) {
  char *path = SDL_GetPrefPath(HZSTD_CSTR(org), HZSTD_CSTR(app));
  const char *found = path ? path : "";
  haze_sdl_pref_path_t result = { .isText = hzstd_text_is_valid_utf8(found, (hzstd_int_t)strlen(found)) };
  if (result.isText) {
    result.path = hzstd_cstr_dup((char *)found);
  }
  SDL_free(path);
  return result;
}

#ifdef _WIN32
extern bool SDL_HazeGetTrayIconRect(SDL_Tray *tray, SDL_Rect *rect);
#endif

void haze_sdl_moveWindowToTray(SDL_Window *window, SDL_Tray *tray) {
  float mouseX = 0.0f;
  float mouseY = 0.0f;
  SDL_GetGlobalMouseState(&mouseX, &mouseY);
  SDL_Point anchor = {(int)mouseX, (int)mouseY};
#ifdef _WIN32
  SDL_Rect icon;
  if (SDL_HazeGetTrayIconRect(tray, &icon)) {
    anchor.x = icon.x + icon.w / 2;
    anchor.y = icon.y + icon.h / 2;
  }
#endif
  SDL_Rect area;
  if (!SDL_GetDisplayUsableBounds(SDL_GetDisplayForPoint(&anchor), &area)) {
    return;
  }
  int width = 0;
  int height = 0;
  SDL_GetWindowSize(window, &width, &height);
  int x = SDL_clamp(anchor.x - width / 2, area.x, area.x + area.w - width);
  int y = SDL_clamp(anchor.y - height / 2, area.y, area.y + area.h - height);
  SDL_SetWindowPosition(window, x, y);
}

/* How the system draws the window's corners: 0 its default, 1 square, 2
   rounded, 3 slightly rounded (the Haze WindowCorners
   members, in order). Windows 11 draws them with the window's own edge and
   shadow (DWM), also for a window without a native titlebar. Elsewhere the
   window manager decides and this does nothing; on Windows 10, which has no
   such attribute, the call is refused and nothing changes. dwmapi is loaded
   here rather than linked, so no program that never asks needs it. */
void haze_sdl_setWindowCorners(SDL_Window *window, hzstd_int_t corners) {
#ifdef _WIN32
  HWND hwnd = (HWND)SDL_GetPointerProperty(
      SDL_GetWindowProperties(window), SDL_PROP_WINDOW_WIN32_HWND_POINTER, NULL);
  if (!hwnd) {
    return;
  }
  typedef HRESULT(WINAPI * HazeDwmSetWindowAttribute)(HWND, DWORD, LPCVOID,
                                                     DWORD);
  HMODULE dwm = LoadLibraryW(L"dwmapi.dll");
  if (!dwm) {
    return;
  }
  HazeDwmSetWindowAttribute set =
      (HazeDwmSetWindowAttribute)(void *)GetProcAddress(dwm,
                                                        "DwmSetWindowAttribute");
  if (set) {
    /* DWMWA_WINDOW_CORNER_PREFERENCE */
    DWORD preference = (DWORD)corners;
    set(hwnd, 33, &preference, sizeof(preference));
  }
  FreeLibrary(dwm);
#else
  (void)window;
  (void)corners;
#endif
}
