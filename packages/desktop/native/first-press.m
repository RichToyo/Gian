// A press on a tab of a window that is behind can begin a drag (v0.8.8). macOS
// asks the view under the pointer whether it wants such a first press
// (`acceptsFirstMouse:`); the pages' answer is no, and the press only brings
// the window to the front. Here that answer becomes yes for a place on one of
// the tabs that a window of Gian has reported (src/first-press.ts), and for
// nothing else. The question is answered, no more: what AppKit and Chromium do
// with a press isn't touched.
#import <AppKit/AppKit.h>
#import <objc/runtime.h>
#include "first-press.h"

/** Chromium's view of a page, and the view of its tab, which the former is in. */
static NSString *const PageClass = @"RenderWidgetHostViewCocoa";
static NSString *const HolderClass = @"WebContentsViewCocoa";

/** What a window has said about its tabs. */
@interface GianFirstPress : NSObject
/** The holder of Gian's own page: never that of a page in the Browser. */
@property(nonatomic, weak) NSView *holder;
/** As large as the page was then. */
@property(nonatomic) NSSize size;
/** Places in the page, from its top left corner. */
@property(nonatomic, copy) NSArray<NSValue *> *tabs;
/** When the window got the keys last, in the time of events. */
@property(nonatomic) NSTimeInterval keySince;
/** The press that got a yes here and that nobody has asked about yet; 0: none. */
@property(nonatomic) NSTimeInterval pressed;
@end

@implementation GianFirstPress
- (void)windowDidBecomeKey:(NSNotification *)notification {
  self.keySince = NSProcessInfo.processInfo.systemUptime;
}
@end

static char stateKey;
static GianFirstPress *StateOf(NSWindow *window) {
  return window ? objc_getAssociatedObject(window, &stateKey) : nil;
}

/** From the top left corner, as the page counts. */
static NSPoint PlaceIn(NSView *view, NSEvent *event) {
  NSPoint at = [view convertPoint:event.locationInWindow fromView:nil];
  if (!view.isFlipped) at.y = NSHeight(view.bounds) - at.y;
  return at;
}

/** No, unless everything says yes. */
static BOOL IsPressOnTab(NSView *view, NSEvent *event, GianFirstPress *state) {
  NSWindow *window = view.window;
  if (!state.holder || view.superview != state.holder) return NO;
  if (event.type != NSEventTypeLeftMouseDown || event.clickCount != 1 || event.window != window) return NO;
  if (event.modifierFlags & (NSEventModifierFlagShift | NSEventModifierFlagControl | NSEventModifierFlagOption | NSEventModifierFlagCommand)) return NO;
  if (event.subtype == NSEventSubtypeTabletPoint || event.subtype == NSEventSubtypeTabletProximity) return NO;
  if (window.attachedSheet || NSApp.modalWindow) return NO;
  // It was in front already when somebody pressed.
  if (window.isKeyWindow && state.keySince <= event.timestamp) return NO;
  // With a yes AppKit gives the view the keys, and Chromium ends what an input method composes.
  if (window.firstResponder != view || ((id<NSTextInputClient>)view).hasMarkedText) return NO;
  if (!NSEqualSizes(view.bounds.size, state.size)) return NO;
  NSPoint at = PlaceIn(view, event);
  for (NSValue *tab in state.tabs) if (NSPointInRect(at, tab.rectValue)) return YES;
  return NO;
}

static BOOL (*chromiumsAnswer)(NSView *, SEL, NSEvent *);
static BOOL AcceptsFirstMouse(NSView *view, SEL selector, NSEvent *event) {
  GianFirstPress *state = StateOf(view.window);
  state.pressed = 0;
  if (chromiumsAnswer(view, selector, event)) return YES;
  if (!state || !event) return NO;
  @try {
    if (!IsPressOnTab(view, event, state)) return NO;
  } @catch (NSException *exception) {
    return NO;
  }
  state.pressed = event.timestamp;
  return YES;
}

/** Null when it is done, else why it can't be. */
static const char *Install(void) {
  if (chromiumsAnswer) return NULL;
  Class page = NSClassFromString(PageClass);
  if (!page || !NSClassFromString(HolderClass)) return "Chromium has no view of this name";
  if (![page isSubclassOfClass:NSView.class] || ![page instancesRespondToSelector:@selector(hasMarkedText)]) return "Chromium's view is another one";
  // Its own, not one that all views have.
  Method answer = NULL;
  unsigned int count = 0;
  Method *methods = class_copyMethodList(page, &count);
  for (unsigned int i = 0; i < count; i++) if (method_getName(methods[i]) == @selector(acceptsFirstMouse:)) answer = methods[i];
  free(methods);
  if (!answer) return "Chromium's view doesn't answer for itself";
  char result[8] = "", argument[8] = "";
  method_getReturnType(answer, result, sizeof result);
  if (method_getNumberOfArguments(answer) == 3) method_getArgumentType(answer, 2, argument, sizeof argument);
  if (strcmp(result, @encode(BOOL)) != 0 || argument[0] != '@') return "Chromium's view answers in another way";
  chromiumsAnswer = (BOOL (*)(NSView *, SEL, NSEvent *))method_getImplementation(answer);
  method_setImplementation(answer, (IMP)AcceptsFirstMouse);
  return NULL;
}

/** The holder of the window's own page: the only one that fills the window, under all the others. */
static NSView *OwnHolder(NSWindow *window) {
  Class holder = NSClassFromString(HolderClass);
  NSView *content = window.contentView, *own = nil;
  NSMutableArray<NSView *> *views = [NSMutableArray arrayWithObject:content];
  BOOL first = YES;
  while (views.count > 0) {
    NSView *view = views.firstObject;
    [views removeObjectAtIndex:0];
    if (![view isKindOfClass:holder]) {
      [views replaceObjectsInRange:NSMakeRange(0, 0) withObjectsFromArray:view.subviews];
      continue;
    }
    if (NSEqualRects([view convertRect:view.bounds toView:content], content.bounds)) {
      if (own || !first) return nil;
      own = view;
    }
    first = NO;
  }
  return own;
}

// ─── What src/first-press.ts calls ──────────────────────────────────────────

/** Of what `getNativeWindowHandle()` gives. */
static NSWindow *WindowOf(napi_env env, napi_value handle) {
  void *data = NULL;
  size_t length = 0;
  bool isBuffer = false;
  if (napi_is_buffer(env, handle, &isBuffer) != napi_ok || !isBuffer) return nil;
  if (napi_get_buffer_info(env, handle, &data, &length) != napi_ok || length != sizeof(void *)) return nil;
  return ((__bridge NSView *)*(void **)data).window;
}

static napi_value Answer(napi_env env, napi_callback_info info) {
  const char *problem = Install();
  if (problem) napi_throw_error(env, NULL, problem);
  return NULL;
}

/** places(handle, width, height, [x, y, width, height, x, …]): the window's tabs from now on. */
static napi_value Places(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    size_t count = 4;
    napi_value given[4];
    double width = 0, height = 0;
    uint32_t length = 0;
    if (napi_get_cb_info(env, info, &count, given, NULL, NULL) != napi_ok || count != 4) return NULL;
    NSWindow *window = WindowOf(env, given[0]);
    if (!window) return NULL;
    GianFirstPress *state = StateOf(window);
    state.tabs = @[];
    if (napi_get_value_double(env, given[1], &width) != napi_ok || napi_get_value_double(env, given[2], &height) != napi_ok
      || napi_get_array_length(env, given[3], &length) != napi_ok || length == 0 || length % 4 != 0) return NULL;
    NSMutableArray<NSValue *> *tabs = [NSMutableArray array];
    for (uint32_t i = 0; i < length; i += 4) {
      double side[4];
      for (uint32_t k = 0; k < 4; k++) {
        napi_value number;
        if (napi_get_element(env, given[3], i + k, &number) != napi_ok || napi_get_value_double(env, number, &side[k]) != napi_ok) return NULL;
      }
      [tabs addObject:[NSValue valueWithRect:NSMakeRect(side[0], side[1], side[2], side[3])]];
    }
    if (!state) {
      state = [[GianFirstPress alloc] init];
      state.keySince = NSProcessInfo.processInfo.systemUptime;
      [NSNotificationCenter.defaultCenter addObserver:state selector:@selector(windowDidBecomeKey:) name:NSWindowDidBecomeKeyNotification object:window];
      objc_setAssociatedObject(window, &stateKey, state, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    }
    state.holder = OwnHolder(window);
    state.size = NSMakeSize(width, height);
    state.tabs = tabs;
    return NULL;
  }
}

/** taken(handle): whether the press that the window's page is to get now is one that got a yes here. Once. */
static napi_value Taken(napi_env env, napi_callback_info info) {
  size_t count = 1;
  napi_value given[1], result;
  if (napi_get_cb_info(env, info, &count, given, NULL, NULL) != napi_ok || count != 1) return NULL;
  GianFirstPress *state = StateOf(WindowOf(env, given[0]));
  NSEvent *now = NSApp.currentEvent;
  // When AppKit is at another press by now, the one before never came, and this one is an ordinary one.
  BOOL taken = state.pressed != 0 && !(now.type == NSEventTypeLeftMouseDown && now.timestamp != state.pressed);
  state.pressed = 0;
  return napi_get_boolean(env, taken, &result) == napi_ok ? result : NULL;
}

napi_value FirstPress(napi_env env) {
  napi_property_descriptor calls[] = {
    { "answer", NULL, Answer, NULL, NULL, NULL, napi_enumerable, NULL },
    { "places", NULL, Places, NULL, NULL, NULL, napi_enumerable, NULL },
    { "taken", NULL, Taken, NULL, NULL, NULL, napi_enumerable, NULL },
  };
  napi_value exports;
  if (napi_create_object(env, &exports) != napi_ok) return NULL;
  if (napi_define_properties(env, exports, sizeof calls / sizeof *calls, calls) != napi_ok) return NULL;
  return exports;
}
