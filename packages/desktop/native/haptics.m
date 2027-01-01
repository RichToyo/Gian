// The light tap a trackpad gives when something snaps into place, for the
// separators in the window (packages/web, workbench/use-sash.ts). Built by
// scripts/build-desktop-haptics.mjs, loaded by src/haptics.ts in Electron's
// main process. macOS does nothing without a Force Touch trackpad under the
// hand, or with haptic feedback turned off in System Settings.
//
// The addon is Gian's only one, so the answer to a first press is in it, too
// (first-press.m).
#import <AppKit/AppKit.h>
#include "first-press.h"

static napi_value Align(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    [[NSHapticFeedbackManager defaultPerformer] performFeedbackPattern:NSHapticFeedbackPatternAlignment
                                                       performanceTime:NSHapticFeedbackPerformanceTimeNow];
  }
  return NULL;
}

NAPI_MODULE_INIT() {
  napi_value align, firstPress = FirstPress(env);
  if (napi_create_function(env, "align", NAPI_AUTO_LENGTH, Align, NULL, &align) != napi_ok) return NULL;
  if (napi_set_named_property(env, exports, "align", align) != napi_ok) return NULL;
  if (firstPress && napi_set_named_property(env, exports, "firstPress", firstPress) != napi_ok) return NULL;
  return exports;
}
