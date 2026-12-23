// The DeskOS desk helper for macOS (M3-T02).
//
// Compiled on the owner's Mac with clang from Apple's Command Line Tools;
// the adapter caches the binary by a hash of this file. It speaks the
// JSON-lines protocol of @deskos/os-helper on stdin and stdout and only does
// what it is asked: screens (AppKit), windows (Quartz and the Accessibility
// API), starting apps (NSWorkspace), and hotkeys (Carbon). Every decision is
// made in TypeScript. Design: docs/DECISIONS.md "mac adapter (M3-T02)".

#import <Cocoa/Cocoa.h>
#import <Carbon/Carbon.h>
#import <ApplicationServices/ApplicationServices.h>
#include <ctype.h>
#include <dlfcn.h>
#include <math.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>

// Maps an Accessibility window to its window number. Private but stable for
// many years (window managers use it); looked up at run time, and windows
// are matched by frame when it is missing.
typedef AXError (*DKGetWindowFn)(AXUIElementRef, CGWindowID *);

static NSLock *DKOutLock;
static dispatch_queue_t DKRequests;
static DKGetWindowFn DKGetWindow;
static NSMutableDictionary<NSNumber *, NSValue *> *DKHotkeys;
static const OSType DKSignature = ('D' << 24) | ('K' << 16) | ('O' << 8) | 'S';

// ---- Output -------------------------------------------------------------

static void DKWriteLine(NSDictionary *object) {
  NSData *data = nil;
  @try {
    if ([NSJSONSerialization isValidJSONObject:object]) {
      data = [NSJSONSerialization dataWithJSONObject:object options:0 error:NULL];
    }
  } @catch (NSException *exception) {
    data = nil;
  }
  if (data == nil) {
    id rid = object[@"id"];
    NSDictionary *fallback = rid != nil
        ? @{@"id" : rid, @"ok" : @NO, @"error" : @"The helper could not write its answer.", @"code" : @"encode"}
        : @{@"event" : @"log"};
    data = [NSJSONSerialization dataWithJSONObject:fallback options:0 error:NULL];
  }
  [DKOutLock lock];
  fwrite(data.bytes, 1, data.length, stdout);
  fputc('\n', stdout);
  fflush(stdout);
  [DKOutLock unlock];
}

static NSError *DKError(NSString *code, NSString *message, NSInteger native) {
  return [NSError errorWithDomain:@"DeskOS"
                             code:native
                         userInfo:@{NSLocalizedDescriptionKey : message ?: @"Failed.", @"code" : code ?: @""}];
}

// JSON true or false. Boxing a C comparison gives 1 or 0, which the adapter refuses.
static NSNumber *DKBool(BOOL value) {
  return value ? @YES : @NO;
}

static NSNumber *DKNum(double value) {
  return @(isfinite(value) ? value : 0);
}

static NSDictionary *DKRect(CGRect r) {
  return @{@"x" : DKNum(r.origin.x), @"y" : DKNum(r.origin.y), @"width" : DKNum(r.size.width), @"height" : DKNum(r.size.height)};
}

static BOOL DKNear(CGRect a, CGRect b) {
  return fabs(a.origin.x - b.origin.x) <= 1 && fabs(a.origin.y - b.origin.y) <= 1 &&
         fabs(a.size.width - b.size.width) <= 1 && fabs(a.size.height - b.size.height) <= 1;
}

// ---- Arguments ----------------------------------------------------------

static NSString *DKArgString(NSDictionary *a, NSString *key) {
  id value = a[key];
  return [value isKindOfClass:[NSString class]] ? value : nil;
}

static NSNumber *DKArgNumber(NSDictionary *a, NSString *key) {
  id value = a[key];
  return [value isKindOfClass:[NSNumber class]] ? value : nil;
}

static BOOL DKArgBool(NSDictionary *a, NSString *key) {
  NSNumber *value = DKArgNumber(a, key);
  return value != nil && value.boolValue;
}

static NSArray<NSString *> *DKArgStrings(NSDictionary *a, NSString *key) {
  id value = a[key];
  NSMutableArray<NSString *> *out = [NSMutableArray array];
  if (![value isKindOfClass:[NSArray class]]) return out;
  for (id item in (NSArray *)value) {
    if ([item isKindOfClass:[NSString class]]) [out addObject:item];
  }
  return out;
}

static BOOL DKArgRect(NSDictionary *a, NSString *key, CGRect *out) {
  id value = a[key];
  if (![value isKindOfClass:[NSDictionary class]]) return NO;
  NSDictionary *d = value;
  for (NSString *k in @[ @"x", @"y", @"width", @"height" ]) {
    if (![d[k] isKindOfClass:[NSNumber class]]) return NO;
  }
  *out = CGRectMake([d[@"x"] doubleValue], [d[@"y"] doubleValue], [d[@"width"] doubleValue],
                    [d[@"height"] doubleValue]);
  return YES;
}

static void DKOnMain(dispatch_block_t block) {
  if ([NSThread isMainThread]) {
    block();
  } else {
    dispatch_sync(dispatch_get_main_queue(), block);
  }
}

// ---- Screens ------------------------------------------------------------

// Quartz coordinates: points, origin at the top left of the main screen,
// y down. AppKit's are y up from the bottom of the main screen.
static NSArray *DKMonitors(void) {
  NSMutableArray *list = [NSMutableArray array];
  DKOnMain(^{
    NSArray<NSScreen *> *screens = [NSScreen screens];
    if (screens.count == 0) return;
    CGFloat top = NSMaxY(screens[0].frame);
    for (NSUInteger i = 0; i < screens.count; i++) {
      NSScreen *screen = screens[i];
      NSNumber *number = screen.deviceDescription[@"NSScreenNumber"];
      NSRect frame = screen.frame;
      NSRect visible = screen.visibleFrame;
      [list addObject:@{
        @"id" : [NSString stringWithFormat:@"%u", number.unsignedIntValue],
        @"name" : screen.localizedName ?: @"",
        @"primary" : DKBool(i == 0),
        @"bounds" : DKRect(CGRectMake(frame.origin.x, top - NSMaxY(frame), frame.size.width, frame.size.height)),
        @"workArea" : DKRect(CGRectMake(visible.origin.x, top - NSMaxY(visible), visible.size.width, visible.size.height)),
        @"scale" : DKNum(screen.backingScaleFactor),
      }];
    }
  });
  return list;
}

// ---- Accessibility --------------------------------------------------------

static NSDictionary *DKAccess(NSDictionary *a) {
  BOOL prompt = DKArgBool(a, @"prompt");
  __block BOOL trusted = NO;
  DKOnMain(^{
    NSDictionary *options = @{(__bridge NSString *)kAXTrustedCheckOptionPrompt : DKBool(prompt)};
    trusted = AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)options);
  });
  return @{@"trusted" : DKBool(trusted)};
}

static id DKAXCopy(AXUIElementRef element, CFStringRef attribute) {
  CFTypeRef value = NULL;
  if (AXUIElementCopyAttributeValue(element, attribute, &value) != kAXErrorSuccess || value == NULL) return nil;
  return CFBridgingRelease(value);
}

static NSString *DKAXString(AXUIElementRef element, CFStringRef attribute) {
  id value = DKAXCopy(element, attribute);
  return [value isKindOfClass:[NSString class]] ? value : nil;
}

static NSNumber *DKAXBool(AXUIElementRef element, CFStringRef attribute) {
  id value = DKAXCopy(element, attribute);
  return [value isKindOfClass:[NSNumber class]] ? value : nil;
}

static BOOL DKAXFrame(AXUIElementRef element, CGRect *out) {
  id position = DKAXCopy(element, kAXPositionAttribute);
  id size = DKAXCopy(element, kAXSizeAttribute);
  if (position == nil || size == nil) return NO;
  CGPoint p = CGPointZero;
  CGSize s = CGSizeZero;
  if (!AXValueGetValue((__bridge AXValueRef)position, kAXValueTypeCGPoint, &p)) return NO;
  if (!AXValueGetValue((__bridge AXValueRef)size, kAXValueTypeCGSize, &s)) return NO;
  *out = CGRectMake(p.x, p.y, s.width, s.height);
  return YES;
}

static CGWindowID DKAXWindowID(AXUIElementRef window) {
  CGWindowID wid = 0;
  if (DKGetWindow != NULL && DKGetWindow(window, &wid) == kAXErrorSuccess) return wid;
  return 0;
}

static NSArray *DKAXWindowsOf(pid_t pid) {
  AXUIElementRef app = AXUIElementCreateApplication(pid);
  if (app == NULL) return @[];
  id windows = DKAXCopy(app, kAXWindowsAttribute);
  CFRelease(app);
  return [windows isKindOfClass:[NSArray class]] ? windows : @[];
}

static BOOL DKCGBounds(CGWindowID wid, CGRect *out) {
  NSArray *info = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, wid));
  NSDictionary *w = info.firstObject;
  id bounds = w[(__bridge NSString *)kCGWindowBounds];
  return [bounds isKindOfClass:[NSDictionary class]] &&
         CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)bounds, out);
}

// The process that owns a window, or 0 when the window is gone.
static pid_t DKPidOf(CGWindowID wid) {
  NSArray *info = CFBridgingRelease(CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, wid));
  NSDictionary *w = info.firstObject;
  id pid = w[(__bridge NSString *)kCGWindowOwnerPID];
  return [pid isKindOfClass:[NSNumber class]] ? (pid_t)[pid intValue] : 0;
}

// The window a request names: its number, and its process when the caller
// knows it. 0 when the request names no window.
static pid_t DKTargetPid(NSDictionary *a, CGWindowID *wid) {
  NSNumber *number = DKArgNumber(a, @"window");
  if (number == nil) return 0;
  *wid = number.unsignedIntValue;
  NSNumber *pid = DKArgNumber(a, @"pid");
  return pid != nil ? (pid_t)pid.intValue : DKPidOf(*wid);
}

// The Accessibility element of a window, retained; NULL when it is gone.
static AXUIElementRef DKCopyAXWindow(pid_t pid, CGWindowID wid) {
  CGRect bounds = CGRectNull;
  BOOL haveBounds = DKCGBounds(wid, &bounds);
  for (id item in DKAXWindowsOf(pid)) {
    AXUIElementRef window = (__bridge AXUIElementRef)item;
    CGWindowID found = DKAXWindowID(window);
    BOOL match = found != 0 && found == wid;
    if (!match && found == 0 && haveBounds) {
      CGRect frame = CGRectZero;
      match = DKAXFrame(window, &frame) && DKNear(frame, bounds);
    }
    if (match) return (AXUIElementRef)CFRetain(window);
  }
  return NULL;
}

static NSError *DKAXFailure(AXError err, NSString *what) {
  switch (err) {
    case kAXErrorAPIDisabled:
      return DKError(@"access", @"No Accessibility access.", err);
    case kAXErrorInvalidUIElement:
      return DKError(@"gone", @"The window is gone.", err);
    case kAXErrorCannotComplete:
      return DKError(@"busy", @"The app did not answer.", err);
    case kAXErrorAttributeUnsupported:
    case kAXErrorIllegalArgument:
      return DKError(@"fixed", @"The app does not let this window move.", err);
    default:
      return DKError(nil, [NSString stringWithFormat:@"Accessibility error %d (%@).", (int)err, what], err);
  }
}

static AXError DKSetPosition(AXUIElementRef window, CGPoint point) {
  AXValueRef value = AXValueCreate(kAXValueTypeCGPoint, &point);
  if (value == NULL) return kAXErrorFailure;
  AXError err = AXUIElementSetAttributeValue(window, kAXPositionAttribute, value);
  CFRelease(value);
  return err;
}

static AXError DKSetSize(AXUIElementRef window, CGSize size) {
  AXValueRef value = AXValueCreate(kAXValueTypeCGSize, &size);
  if (value == NULL) return kAXErrorFailure;
  AXError err = AXUIElementSetAttributeValue(window, kAXSizeAttribute, value);
  CFRelease(value);
  return err;
}

static void DKRaise(AXUIElementRef app, AXUIElementRef window) {
  AXUIElementSetAttributeValue(app, kAXFrontmostAttribute, kCFBooleanTrue);
  AXUIElementSetAttributeValue(window, kAXMainAttribute, kCFBooleanTrue);
  AXUIElementPerformAction(window, kAXRaiseAction);
}

// ---- Windows --------------------------------------------------------------

static NSDictionary *DKAppForPid(pid_t pid, NSString *owner) {
  NSRunningApplication *app = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
  if (app == nil) {
    return @{@"name" : owner ?: @"", @"bundleId" : @"", @"bundlePath" : @"", @"policy" : @2};
  }
  return @{
    @"name" : app.localizedName ?: (owner ?: @""),
    @"bundleId" : app.bundleIdentifier ?: @"",
    @"bundlePath" : app.bundleURL.path ?: @"",
    @"policy" : @((NSInteger)app.activationPolicy),
  };
}

// Title, state, and document of each window of an app, by window number.
// `candidates` are the app's windows as Quartz lists them, for matching by
// frame when the window number cannot be read.
static void DKReadAXWindows(pid_t pid, NSArray<NSDictionary *> *candidates,
                            NSMutableDictionary<NSNumber *, NSDictionary *> *into) {
  NSMutableSet<NSNumber *> *taken = [NSMutableSet set];
  for (id item in DKAXWindowsOf(pid)) {
    AXUIElementRef window = (__bridge AXUIElementRef)item;
    NSNumber *wid = nil;
    CGWindowID found = DKAXWindowID(window);
    if (found != 0) {
      wid = @(found);
    } else {
      CGRect frame = CGRectZero;
      if (!DKAXFrame(window, &frame)) continue;
      for (NSDictionary *candidate in candidates) {
        CGRect bounds = CGRectZero;
        if ([taken containsObject:candidate[@"id"]]) continue;
        if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)candidate[@"bounds"], &bounds)) continue;
        if (DKNear(frame, bounds)) {
          wid = candidate[@"id"];
          break;
        }
      }
    }
    if (wid == nil) continue;
    [taken addObject:wid];
    NSMutableDictionary *ax = [NSMutableDictionary dictionary];
    ax[@"ax"] = @YES;
    NSString *title = DKAXString(window, kAXTitleAttribute);
    if (title != nil) ax[@"title"] = title;
    NSNumber *minimized = DKAXBool(window, kAXMinimizedAttribute);
    if (minimized != nil) ax[@"minimized"] = DKBool(minimized.boolValue);
    NSString *subrole = DKAXString(window, kAXSubroleAttribute);
    if (subrole != nil) ax[@"subrole"] = subrole;
    NSNumber *full = DKAXBool(window, CFSTR("AXFullScreen"));
    if (full != nil) ax[@"fullscreen"] = DKBool(full.boolValue);
    NSString *document = DKAXString(window, kAXDocumentAttribute);
    if (document != nil) {
      NSURL *url = [NSURL URLWithString:document];
      if (url.isFileURL && url.path.length > 0) ax[@"document"] = url.path;
    }
    into[wid] = ax;
  }
}

static NSDictionary *DKWindows(NSDictionary *a) {
  NSMutableSet<NSString *> *only = nil;
  if (a[@"bundles"] != nil) {
    only = [NSMutableSet set];
    for (NSString *bundle in DKArgStrings(a, @"bundles")) [only addObject:bundle.lowercaseString];
  }
  BOOL trusted = AXIsProcessTrusted();
  pid_t me = getpid();
  NSArray *info = CFBridgingRelease(
      CGWindowListCopyWindowInfo(kCGWindowListOptionAll | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
  NSMutableArray<NSDictionary *> *normal = [NSMutableArray array];
  NSMutableDictionary<NSNumber *, NSMutableArray *> *byPid = [NSMutableDictionary dictionary];
  for (NSDictionary *w in info) {
    NSNumber *layer = w[(__bridge NSString *)kCGWindowLayer];
    NSNumber *pid = w[(__bridge NSString *)kCGWindowOwnerPID];
    NSNumber *wid = w[(__bridge NSString *)kCGWindowNumber];
    id bounds = w[(__bridge NSString *)kCGWindowBounds];
    if (layer == nil || layer.integerValue != 0 || pid == nil || wid == nil) continue;
    if (pid.intValue == me || ![bounds isKindOfClass:[NSDictionary class]]) continue;
    [normal addObject:w];
    NSMutableArray *list = byPid[pid];
    if (list == nil) {
      list = [NSMutableArray array];
      byPid[pid] = list;
    }
    [list addObject:@{@"id" : wid, @"bounds" : bounds}];
  }
  NSMutableDictionary<NSNumber *, NSDictionary *> *apps = [NSMutableDictionary dictionary];
  NSMutableDictionary<NSNumber *, NSDictionary *> *ax = [NSMutableDictionary dictionary];
  NSMutableArray *out = [NSMutableArray array];
  for (NSDictionary *w in normal) {
    NSNumber *pid = w[(__bridge NSString *)kCGWindowOwnerPID];
    NSNumber *wid = w[(__bridge NSString *)kCGWindowNumber];
    NSDictionary *app = apps[pid];
    if (app == nil) {
      id owner = w[(__bridge NSString *)kCGWindowOwnerName];
      app = DKAppForPid(pid.intValue, [owner isKindOfClass:[NSString class]] ? owner : nil);
      apps[pid] = app;
      NSString *bundle = [app[@"bundleId"] lowercaseString];
      if (trusted && (only == nil || [only containsObject:bundle])) DKReadAXWindows(pid.intValue, byPid[pid], ax);
    }
    CGRect bounds = CGRectZero;
    CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)w[(__bridge NSString *)kCGWindowBounds], &bounds);
    NSNumber *alpha = w[(__bridge NSString *)kCGWindowAlpha];
    NSMutableDictionary *entry = [NSMutableDictionary dictionary];
    entry[@"id"] = wid;
    entry[@"pid"] = pid;
    entry[@"app"] = app[@"name"];
    entry[@"bundleId"] = app[@"bundleId"];
    entry[@"bundlePath"] = app[@"bundlePath"];
    entry[@"policy"] = app[@"policy"];
    entry[@"layer"] = @0;
    entry[@"alpha"] = alpha ?: @1;
    entry[@"onScreen"] = DKBool([w[(__bridge NSString *)kCGWindowIsOnscreen] boolValue]);
    entry[@"rect"] = DKRect(bounds);
    NSDictionary *known = ax[wid];
    if (known != nil) [entry addEntriesFromDictionary:known];
    if (entry[@"title"] == nil) {
      id name = w[(__bridge NSString *)kCGWindowName];
      entry[@"title"] = [name isKindOfClass:[NSString class]] ? name : @"";
    }
    [out addObject:entry];
  }
  return @{@"trusted" : DKBool(trusted), @"windowIds" : DKBool(DKGetWindow != NULL), @"windows" : out};
}

static id DKPlace(NSDictionary *a, NSError **error) {
  CGWindowID wid = 0;
  pid_t pid = DKTargetPid(a, &wid);
  CGRect rect = CGRectZero;
  if (DKArgNumber(a, @"window") == nil || !DKArgRect(a, @"rect", &rect)) {
    *error = DKError(@"bad_args", @"place needs window and rect.", 0);
    return nil;
  }
  if (!AXIsProcessTrusted()) {
    *error = DKError(@"access", @"No Accessibility access.", 0);
    return nil;
  }
  AXUIElementRef window = pid > 0 ? DKCopyAXWindow(pid, wid) : NULL;
  if (window == NULL) {
    *error = DKError(@"gone", @"The window is gone.", 0);
    return nil;
  }
  if (DKAXBool(window, CFSTR("AXFullScreen")).boolValue) {
    CFRelease(window);
    *error = DKError(@"fullscreen", @"The window is in full screen.", 0);
    return nil;
  }
  if (DKAXBool(window, kAXMinimizedAttribute).boolValue) {
    AXUIElementSetAttributeValue(window, kAXMinimizedAttribute, kCFBooleanFalse);
  }
  AXUIElementRef app = AXUIElementCreateApplication(pid);
  // Apps with this on (some browsers, editors) animate moves and get them wrong.
  BOOL enhanced = DKAXBool(app, CFSTR("AXEnhancedUserInterface")).boolValue;
  if (enhanced) AXUIElementSetAttributeValue(app, CFSTR("AXEnhancedUserInterface"), kCFBooleanFalse);
  // Move first so the size is not held to the old screen, then size, then move again.
  AXError moved = DKSetPosition(window, rect.origin);
  DKSetSize(window, rect.size);
  if (moved == kAXErrorSuccess) moved = DKSetPosition(window, rect.origin);
  if (enhanced) AXUIElementSetAttributeValue(app, CFSTR("AXEnhancedUserInterface"), kCFBooleanTrue);
  if (DKArgBool(a, @"raise")) DKRaise(app, window);
  CGRect now = rect;
  BOOL haveFrame = DKAXFrame(window, &now);
  CFRelease(app);
  CFRelease(window);
  if (moved != kAXErrorSuccess) {
    *error = DKAXFailure(moved, @"move");
    return nil;
  }
  return DKRect(haveFrame ? now : rect);
}

static id DKFocus(NSDictionary *a, NSError **error) {
  CGWindowID wid = 0;
  pid_t pid = DKTargetPid(a, &wid);
  if (DKArgNumber(a, @"window") == nil) {
    *error = DKError(@"bad_args", @"focus needs window.", 0);
    return nil;
  }
  if (!AXIsProcessTrusted()) {
    *error = DKError(@"access", @"No Accessibility access.", 0);
    return nil;
  }
  AXUIElementRef window = pid > 0 ? DKCopyAXWindow(pid, wid) : NULL;
  if (window == NULL) {
    *error = DKError(@"gone", @"The window is gone.", 0);
    return nil;
  }
  if (DKAXBool(window, kAXMinimizedAttribute).boolValue) {
    AXUIElementSetAttributeValue(window, kAXMinimizedAttribute, kCFBooleanFalse);
  }
  AXUIElementRef app = AXUIElementCreateApplication(pid);
  DKRaise(app, window);
  CFRelease(app);
  CFRelease(window);
  // Activation lands a moment later.
  BOOL focused = NO;
  for (int i = 0; i < 10 && !focused; i++) {
    usleep(50 * 1000);
    __block pid_t front = 0;
    DKOnMain(^{
      front = NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier;
    });
    focused = front == pid;
  }
  return @{@"focused" : DKBool(focused)};
}

static id DKClose(NSDictionary *a, NSError **error) {
  CGWindowID wid = 0;
  pid_t pid = DKTargetPid(a, &wid);
  if (DKArgNumber(a, @"window") == nil) {
    *error = DKError(@"bad_args", @"close needs window.", 0);
    return nil;
  }
  AXUIElementRef window = pid > 0 ? DKCopyAXWindow(pid, wid) : NULL;
  if (window == NULL) return [NSNull null];
  id button = DKAXCopy(window, kAXCloseButtonAttribute);
  AXError err = button != nil ? AXUIElementPerformAction((__bridge AXUIElementRef)button, kAXPressAction)
                              : kAXErrorFailure;
  CFRelease(window);
  if (err != kAXErrorSuccess) {
    *error = DKAXFailure(err, @"close");
    return nil;
  }
  return [NSNull null];
}

// ---- Apps -----------------------------------------------------------------

static NSString *DKInfoString(NSBundle *bundle, NSString *key) {
  id value = [bundle objectForInfoDictionaryKey:key];
  if (![value isKindOfClass:[NSString class]]) return nil;
  NSString *text = value;
  return text.length > 0 ? text : nil;
}

static NSDictionary *DKAppInfo(NSURL *url) {
  NSBundle *bundle = [NSBundle bundleWithURL:url];
  NSString *name = DKInfoString(bundle, @"CFBundleDisplayName");
  if (name == nil) name = DKInfoString(bundle, @"CFBundleName");
  if (name == nil) name = url.lastPathComponent.stringByDeletingPathExtension;
  return @{@"path" : url.path ?: @"", @"bundleId" : bundle.bundleIdentifier ?: @"", @"name" : name ?: @""};
}

static id DKFindApp(NSDictionary *a) {
  NSString *name = DKArgString(a, @"name");
  if (name.length == 0) return [NSNull null];
  NSFileManager *files = NSFileManager.defaultManager;
  NSWorkspace *workspace = NSWorkspace.sharedWorkspace;
  if ([name hasPrefix:@"/"]) {
    BOOL folder = NO;
    if ([files fileExistsAtPath:name isDirectory:&folder] && folder &&
        [name.pathExtension.lowercaseString isEqualToString:@"app"]) {
      return DKAppInfo([NSURL fileURLWithPath:name]);
    }
    return [NSNull null];
  }
  if ([name containsString:@"/"]) return [NSNull null];
  NSString *wanted = [name.pathExtension.lowercaseString isEqualToString:@"app"]
                         ? name.lowercaseString
                         : [name.lowercaseString stringByAppendingString:@".app"];
  NSArray<NSString *> *folders = @[
    @"/Applications", @"/Applications/Utilities", @"/System/Applications", @"/System/Applications/Utilities",
    [NSHomeDirectory() stringByAppendingPathComponent:@"Applications"], @"/System/Library/CoreServices",
    @"/System/Library/CoreServices/Applications"
  ];
  for (NSString *folder in folders) {
    for (NSString *entry in [files contentsOfDirectoryAtPath:folder error:NULL]) {
      if ([entry.lowercaseString isEqualToString:wanted]) {
        return DKAppInfo([NSURL fileURLWithPath:[folder stringByAppendingPathComponent:entry]]);
      }
    }
  }
  NSURL *byId = [workspace URLForApplicationWithBundleIdentifier:name];
  if (byId != nil) return DKAppInfo(byId);
  // Deprecated, but it is the one call that finds an app by name anywhere.
  NSString *path = [workspace fullPathForApplication:name];
  if (path != nil) return DKAppInfo([NSURL fileURLWithPath:path]);
  return [NSNull null];
}

static id DKDefaultBrowser(void) {
  NSURL *app = [NSWorkspace.sharedWorkspace URLForApplicationToOpenURL:[NSURL URLWithString:@"https://example.com"]];
  return app != nil ? DKAppInfo(app) : [NSNull null];
}

static id DKLaunch(NSDictionary *a, NSError **error) {
  NSString *appPath = DKArgString(a, @"app");
  NSString *web = DKArgString(a, @"url");
  NSMutableArray<NSURL *> *urls = [NSMutableArray array];
  for (NSString *file in DKArgStrings(a, @"files")) [urls addObject:[NSURL fileURLWithPath:file]];
  if (web != nil) {
    NSURL *url = [NSURL URLWithString:web];
    if (url == nil) {
      *error = DKError(@"bad_args", @"Not a web address.", 0);
      return nil;
    }
    [urls addObject:url];
  }
  NSURL *appURL = appPath != nil ? [NSURL fileURLWithPath:appPath] : nil;
  if (appURL == nil && urls.count == 0) {
    *error = DKError(@"bad_args", @"launch needs an app or something to open.", 0);
    return nil;
  }
  NSWorkspaceOpenConfiguration *config = [NSWorkspaceOpenConfiguration configuration];
  config.activates = YES;
  NSArray<NSString *> *arguments = DKArgStrings(a, @"args");
  if (arguments.count > 0) config.arguments = arguments;
  if (DKArgBool(a, @"newInstance")) config.createsNewApplicationInstance = YES;

  dispatch_semaphore_t done = dispatch_semaphore_create(0);
  __block NSRunningApplication *started = nil;
  __block NSError *failure = nil;
  void (^finish)(NSRunningApplication *, NSError *) = ^(NSRunningApplication *app, NSError *err) {
    started = app;
    failure = err;
    dispatch_semaphore_signal(done);
  };
  NSWorkspace *workspace = NSWorkspace.sharedWorkspace;
  DKOnMain(^{
    if (appURL != nil && urls.count > 0) {
      [workspace openURLs:urls withApplicationAtURL:appURL configuration:config completionHandler:finish];
    } else if (appURL != nil) {
      [workspace openApplicationAtURL:appURL configuration:config completionHandler:finish];
    } else {
      [workspace openURL:urls[0] configuration:config completionHandler:finish];
    }
  });
  if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, (int64_t)45 * (int64_t)NSEC_PER_SEC)) != 0) {
    *error = DKError(@"timeout", @"macOS did not say whether it started.", 0);
    return nil;
  }
  if (failure != nil) {
    *error = DKError(@"launch", failure.localizedDescription, failure.code);
    return nil;
  }
  return @{@"pid" : @(started != nil ? started.processIdentifier : 0), @"bundleId" : started.bundleIdentifier ?: @""};
}

// ---- Hotkeys --------------------------------------------------------------

static OSStatus DKHotkeyPressed(EventHandlerCallRef next, EventRef event, void *data) {
  EventHotKeyID hotkey;
  OSStatus status = GetEventParameter(event, kEventParamDirectObject, typeEventHotKeyID, NULL,
                                      sizeof(hotkey), NULL, &hotkey);
  if (status == noErr && hotkey.signature == DKSignature) {
    DKWriteLine(@{@"event" : @"hotkey", @"hotkey" : @(hotkey.id)});
  }
  return noErr;
}

// The key that types this letter or digit in the current keyboard layout, so
// Ctrl+Option+A means the A key on an AZERTY keyboard too. Main thread only.
static UInt16 DKLayoutKeyCode(unichar wanted) {
  TISInputSourceRef source = TISCopyCurrentASCIICapableKeyboardLayoutInputSource();
  if (source == NULL) return UINT16_MAX;
  UInt16 found = UINT16_MAX;
  CFDataRef data = (CFDataRef)TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData);
  if (data != NULL) {
    const UCKeyboardLayout *layout = (const UCKeyboardLayout *)CFDataGetBytePtr(data);
    UInt32 keyboard = LMGetKbdType();
    for (UInt16 code = 0; code < 128 && found == UINT16_MAX; code++) {
      UInt32 dead = 0;
      UniChar chars[4];
      UniCharCount length = 0;
      OSStatus status = UCKeyTranslate(layout, code, kUCKeyActionDisplay, 0, keyboard,
                                       kUCKeyTranslateNoDeadKeysMask, &dead, 4, &length, chars);
      if (status == noErr && length == 1 && chars[0] < 128 && tolower((int)chars[0]) == (int)wanted) {
        found = code;
      }
    }
  }
  CFRelease(source);
  return found;
}

static id DKRegisterHotkey(NSDictionary *a, NSError **error) {
  NSNumber *hid = DKArgNumber(a, @"hotkey");
  NSNumber *modifiers = DKArgNumber(a, @"modifiers");
  NSNumber *keyCode = DKArgNumber(a, @"keyCode");
  NSString *character = DKArgString(a, @"character");
  if (hid == nil || modifiers == nil || keyCode == nil) {
    *error = DKError(@"bad_args", @"registerHotkey needs hotkey, modifiers, and keyCode.", 0);
    return nil;
  }
  __block OSStatus status = noErr;
  DKOnMain(^{
    UInt32 code = keyCode.unsignedIntValue;
    if (character.length == 1) {
      UInt16 mapped = DKLayoutKeyCode([character.lowercaseString characterAtIndex:0]);
      if (mapped != UINT16_MAX) code = mapped;
    }
    NSValue *old = DKHotkeys[hid];
    if (old != nil) {
      UnregisterEventHotKey((EventHotKeyRef)old.pointerValue);
      [DKHotkeys removeObjectForKey:hid];
    }
    EventHotKeyID hotkey = {DKSignature, hid.unsignedIntValue};
    EventHotKeyRef ref = NULL;
    status = RegisterEventHotKey(code, modifiers.unsignedIntValue, hotkey, GetApplicationEventTarget(), 0, &ref);
    if (status == noErr && ref != NULL) DKHotkeys[hid] = [NSValue valueWithPointer:ref];
  });
  if (status == eventHotKeyExistsErr) {
    *error = DKError(@"taken", @"Another app already uses this hotkey.", status);
    return nil;
  }
  if (status != noErr) {
    *error = DKError(@"refused", [NSString stringWithFormat:@"macOS refused the hotkey (error %d).", (int)status], status);
    return nil;
  }
  return [NSNull null];
}

static id DKUnregisterHotkey(NSDictionary *a) {
  NSNumber *hid = DKArgNumber(a, @"hotkey");
  if (hid == nil) return [NSNull null];
  DKOnMain(^{
    NSValue *ref = DKHotkeys[hid];
    if (ref != nil) {
      UnregisterEventHotKey((EventHotKeyRef)ref.pointerValue);
      [DKHotkeys removeObjectForKey:hid];
    }
  });
  return [NSNull null];
}

// ---- Requests -------------------------------------------------------------

static void DKHandle(NSNumber *rid, NSString *op, NSDictionary *a) {
  NSError *error = nil;
  id value = nil;
  @try {
    if ([op isEqualToString:@"ping"]) {
      value = @{@"pid" : @(getpid())};
    } else if ([op isEqualToString:@"monitors"]) {
      value = DKMonitors();
    } else if ([op isEqualToString:@"windows"]) {
      value = DKWindows(a);
    } else if ([op isEqualToString:@"access"]) {
      value = DKAccess(a);
    } else if ([op isEqualToString:@"place"]) {
      value = DKPlace(a, &error);
    } else if ([op isEqualToString:@"focus"]) {
      value = DKFocus(a, &error);
    } else if ([op isEqualToString:@"close"]) {
      value = DKClose(a, &error);
    } else if ([op isEqualToString:@"launch"]) {
      value = DKLaunch(a, &error);
    } else if ([op isEqualToString:@"findApp"]) {
      value = DKFindApp(a);
    } else if ([op isEqualToString:@"defaultBrowser"]) {
      value = DKDefaultBrowser();
    } else if ([op isEqualToString:@"registerHotkey"]) {
      value = DKRegisterHotkey(a, &error);
    } else if ([op isEqualToString:@"unregisterHotkey"]) {
      value = DKUnregisterHotkey(a);
    } else {
      error = DKError(@"unknown_op", [NSString stringWithFormat:@"Unknown op: %@", op], 0);
    }
  } @catch (NSException *exception) {
    error = DKError(@"exception", exception.reason ?: exception.name, 0);
  }
  if (error != nil) {
    NSMutableDictionary *reply = [NSMutableDictionary dictionary];
    reply[@"id"] = rid;
    reply[@"ok"] = @NO;
    reply[@"error"] = error.localizedDescription ?: @"Failed.";
    NSString *code = error.userInfo[@"code"];
    if (code.length > 0) reply[@"code"] = code;
    if (error.code != 0) reply[@"native"] = @(error.code);
    DKWriteLine(reply);
  } else {
    DKWriteLine(@{@"id" : rid, @"ok" : @YES, @"value" : value ?: [NSNull null]});
  }
}

// One request per line. The daemon closing our input means it is gone.
static void DKReadRequests(void) {
  char *line = NULL;
  size_t capacity = 0;
  ssize_t length;
  while ((length = getline(&line, &capacity, stdin)) > 0) {
    @autoreleasepool {
      while (length > 0 && (line[length - 1] == '\n' || line[length - 1] == '\r')) length--;
      if (length == 0) continue;
      NSData *data = [NSData dataWithBytes:line length:(NSUInteger)length];
      id object = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
      if (![object isKindOfClass:[NSDictionary class]]) continue;
      NSDictionary *request = object;
      NSNumber *rid = DKArgNumber(request, @"id");
      NSString *op = DKArgString(request, @"op");
      if (rid == nil || op == nil) continue;
      dispatch_async(DKRequests, ^{
        @autoreleasepool {
          DKHandle(rid, op, request);
        }
      });
    }
  }
  free(line);
  exit(0);
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    signal(SIGPIPE, SIG_IGN);
    DKOutLock = [[NSLock alloc] init];
    DKHotkeys = [NSMutableDictionary dictionary];
    DKRequests = dispatch_queue_create("deskos.requests", DISPATCH_QUEUE_SERIAL);
    DKGetWindow = (DKGetWindowFn)dlsym(RTLD_DEFAULT, "_AXUIElementGetWindow");
    // A hung app must not hold every request up for long.
    AXUIElementRef everything = AXUIElementCreateSystemWide();
    AXUIElementSetMessagingTimeout(everything, 2.0f);
    CFRelease(everything);

    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];

    EventTypeSpec pressed = {kEventClassKeyboard, kEventHotKeyPressed};
    InstallEventHandler(GetApplicationEventTarget(), DKHotkeyPressed, 1, &pressed, NULL, NULL);

    [[NSNotificationCenter defaultCenter] addObserverForName:NSApplicationDidChangeScreenParametersNotification
                                                      object:nil
                                                       queue:[NSOperationQueue mainQueue]
                                                  usingBlock:^(NSNotification *note) {
                                                    DKWriteLine(@{@"event" : @"displays"});
                                                  }];

    [NSThread detachNewThreadWithBlock:^{
      DKReadRequests();
    }];
    DKWriteLine(@{
      @"event" : @"ready",
      @"protocol" : @1,
      @"pid" : @(getpid()),
      @"trusted" : DKBool(AXIsProcessTrusted()),
      @"windowIds" : DKBool(DKGetWindow != NULL)
    });
    [NSApp run];
  }
  return 0;
}
