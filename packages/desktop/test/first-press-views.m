// For first-press.test.ts: a window that is never shown, with made-up views of
// Chromium's names in it, and made-up events that nobody sends. The addon is
// asked about them as AppKit would ask. Never part of the app.
#import <AppKit/AppKit.h>
#import <objc/runtime.h>
#include <node_api.h>

static BOOL chromiumSaysYes, isKey, hasSheet, isMarked;

@interface TestWindow : NSWindow
@end
@implementation TestWindow
- (BOOL)isKeyWindow { return isKey; }
- (NSWindow *)attachedSheet { return hasSheet ? self : nil; }
@end

@interface TestEvent : NSEvent
@property NSEventType type;
@property NSEventSubtype subtype;
@property NSPoint locationInWindow;
@property NSEventModifierFlags modifierFlags;
@property NSInteger clickCount;
@property NSTimeInterval timestamp;
@property(weak) NSWindow *window;
@end
@implementation TestEvent
@synthesize type, subtype, locationInWindow, modifierFlags, clickCount, timestamp, window;
@end

/** What the view of a page does, but for its answer. */
@interface TestPage : NSView
@end
@implementation TestPage
- (BOOL)acceptsFirstResponder { return YES; }
- (BOOL)hasMarkedText { return isMarked; }
@end

static BOOL Chromium(id view, SEL selector, NSEvent *event) { return chromiumSaysYes; }
static NSView *pages[3];
static TestWindow *window;

/** open(kind, width, height): `right`, or a Chromium that has changed: `none`, `bare` (the page without its holder), `inherits`, `object`. */
static napi_value Open(napi_env env, napi_callback_info info) {
  size_t count = 3;
  napi_value given[3], handle;
  char kind[16];
  double width, height;
  void *data;
  napi_get_cb_info(env, info, &count, given, NULL, NULL);
  napi_get_value_string_utf8(env, given[0], kind, sizeof kind, NULL);
  napi_get_value_double(env, given[1], &width);
  napi_get_value_double(env, given[2], &height);
  [NSApplication sharedApplication];
  Class page = objc_allocateClassPair(TestPage.class, strcmp(kind, "none") == 0 ? "AnotherView" : "RenderWidgetHostViewCocoa", 0);
  if (strcmp(kind, "inherits") != 0) class_addMethod(page, @selector(acceptsFirstMouse:), (IMP)Chromium, strcmp(kind, "object") == 0 ? "@@:@" : "B@:@");
  objc_registerClassPair(page);
  Class holder = objc_allocateClassPair(NSView.class, strcmp(kind, "bare") == 0 ? "AnotherHolder" : "WebContentsViewCocoa", 0);
  objc_registerClassPair(holder);
  window = [[TestWindow alloc] initWithContentRect:NSMakeRect(0, 0, width, height) styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:YES];
  window.releasedWhenClosed = NO;
  // Gian's own page, a page of the Browser on its right half, and one that fills the window as well.
  NSRect frames[] = { NSMakeRect(0, 0, width, height), NSMakeRect(width / 2, 0, width / 2, height), NSMakeRect(0, 0, width, height) };
  NSView *between = [[NSView alloc] initWithFrame:frames[0]];
  [window.contentView addSubview:between];
  for (int i = 0; i < 3; i++) {
    NSView *outer = [[holder alloc] initWithFrame:frames[i]];
    pages[i] = [[page alloc] initWithFrame:outer.bounds];
    [outer addSubview:pages[i]];
    if (i < 2) [between addSubview:outer];
  }
  napi_create_buffer(env, sizeof(void *), &data, &handle);
  *(void **)data = (__bridge void *)window.contentView;
  return handle;
}

static double Number(napi_env env, napi_value from, const char *name, double other) {
  napi_value value;
  napi_valuetype type;
  double number = other;
  if (napi_get_named_property(env, from, name, &value) == napi_ok && napi_typeof(env, value, &type) == napi_ok && type == napi_number) napi_get_value_double(env, value, &number);
  return number;
}

/** ask({ x, y, … }): what a page's view answers; `page` 0 is Gian's own. */
static napi_value Ask(napi_env env, napi_callback_info info) {
  size_t count = 1;
  napi_value o, answer;
  napi_get_cb_info(env, info, &count, &o, NULL, NULL);
  chromiumSaysYes = Number(env, o, "chromium", 0) != 0;
  hasSheet = Number(env, o, "sheet", 0) != 0;
  isMarked = Number(env, o, "marked", 0) != 0;
  NSView *page = pages[(int)Number(env, o, "page", 0)];
  int keys = (int)Number(env, o, "keys", 0);
  [window makeFirstResponder:keys < 0 ? nil : pages[keys]];
  TestEvent *event = [[TestEvent alloc] init];
  event.type = (NSEventType)Number(env, o, "type", NSEventTypeLeftMouseDown);
  event.subtype = (NSEventSubtype)Number(env, o, "subtype", 0);
  event.modifierFlags = (NSEventModifierFlags)Number(env, o, "flags", 0);
  event.clickCount = (NSInteger)Number(env, o, "clicks", 1);
  event.timestamp = NSProcessInfo.processInfo.systemUptime - Number(env, o, "ago", 0);
  event.window = Number(env, o, "elsewhere", 0) ? nil : window;
  event.locationInWindow = NSMakePoint(Number(env, o, "x", 0), NSHeight(window.contentView.bounds) - Number(env, o, "y", 0));
  BOOL yes = ((BOOL (*)(id, SEL, id))[page methodForSelector:@selector(acceptsFirstMouse:)])(page, @selector(acceptsFirstMouse:), event);
  napi_get_boolean(env, yes, &answer);
  return answer;
}

/** key(on): the window gets the keys now, or has lost them. */
static napi_value Key(napi_env env, napi_callback_info info) {
  size_t count = 1;
  napi_value given;
  bool on;
  napi_get_cb_info(env, info, &count, &given, NULL, NULL);
  napi_get_value_bool(env, given, &on);
  isKey = on;
  if (on) [NSNotificationCenter.defaultCenter postNotificationName:NSWindowDidBecomeKeyNotification object:window];
  return NULL;
}

/** change(what): `grow` the page alone, `fill` the window with a second page, or `swap` the page's view for a new one. */
static napi_value Change(napi_env env, napi_callback_info info) {
  size_t count = 1;
  napi_value given;
  char what[8];
  napi_get_cb_info(env, info, &count, &given, NULL, NULL);
  napi_get_value_string_utf8(env, given, what, sizeof what, NULL);
  if (strcmp(what, "grow") == 0) [pages[0] setFrameSize:NSMakeSize(NSWidth(pages[0].frame) + 1, NSHeight(pages[0].frame))];
  if (strcmp(what, "fill") == 0) [pages[0].superview.superview addSubview:pages[2].superview];
  if (strcmp(what, "swap") == 0) {
    NSView *next = [[pages[0].class alloc] initWithFrame:pages[0].frame], *holder = pages[0].superview;
    [pages[0] removeFromSuperview];
    [holder addSubview:next];
    pages[0] = next;
  }
  return NULL;
}

NAPI_MODULE_INIT() {
  napi_property_descriptor calls[] = {
    { "open", NULL, Open, NULL, NULL, NULL, napi_enumerable, NULL },
    { "ask", NULL, Ask, NULL, NULL, NULL, napi_enumerable, NULL },
    { "key", NULL, Key, NULL, NULL, NULL, napi_enumerable, NULL },
    { "change", NULL, Change, NULL, NULL, NULL, napi_enumerable, NULL },
  };
  napi_define_properties(env, exports, sizeof calls / sizeof *calls, calls);
  return exports;
}
