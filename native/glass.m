#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#import <ImageIO/ImageIO.h>
#include <math.h>
#include <node_api.h>
#include <string.h>

@interface CCNotifyGlassHost : NSView
@end

@implementation CCNotifyGlassHost
- (BOOL)isFlipped { return YES; }
- (NSView *)hitTest:(NSPoint)point { return nil; }
- (NSArray *)accessibilityChildren { return @[]; }
@end

// NSGlassEffectView는 실행 중인 AppKit에서 찾는다.
@protocol CCNotifyGlassCorners
@property CGFloat cornerRadius;
@property (strong) NSView *contentView;
@end

typedef struct {
    NSRect frame;
    CGFloat radius;
    CGFloat opacity;
    CGFloat tab;
} GlassRect;

enum { MaxGlassViews = 256 };
enum { Columns = 12, Rows = 7, FrameCount = Columns * Rows };
static id pigmentImage;

// Electron이 패키지에서 읽어 온 작은 그림 한 장을 모든 탭이 공유한다.
static napi_value loadPigment(napi_env env, napi_callback_info info) {
    napi_value arg, result;
    size_t argc = 1, size = 0;
    void *bytes = NULL;
    if (!pigmentImage && napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) == napi_ok &&
        argc == 1 && napi_get_buffer_info(env, arg, &bytes, &size) == napi_ok && size && size <= 1024 * 1024) {
        NSData *data = [NSData dataWithBytes:bytes length:size];
        CGImageSourceRef source = CGImageSourceCreateWithData((__bridge CFDataRef)data, NULL);
        if (source) {
            CGImageRef image = CGImageSourceCreateImageAtIndex(source, 0, NULL);
            if (image && CGImageGetWidth(image) == Columns * 54 && CGImageGetHeight(image) == Rows * 112)
                pigmentImage = CFBridgingRelease(image);
            else if (image) CGImageRelease(image);
            CFRelease(source);
        }
    }
    napi_get_boolean(env, pigmentImage != nil, &result);
    return result;
}

// 두 레이어를 번갈아 섞는다. 가려진 쪽만 다음 그림으로 바꾼다.
static CALayer *paintLayer(BOOL upper, CFTimeInterval start) {
    CALayer *layer = [CALayer layer];
    layer.contents = pigmentImage;
    NSMutableArray *tiles = [NSMutableArray arrayWithCapacity:FrameCount];
    NSMutableArray *weights = [NSMutableArray arrayWithCapacity:FrameCount + 1];
    for (int i = 0; i < FrameCount; i++) {
        int tile = (i % 2 == upper ? i : i + 1) % FrameCount;
        NSRect unit = NSMakeRect((tile % Columns) / (CGFloat)Columns, (tile / Columns) / (CGFloat)Rows,
                                 1.0 / Columns, 1.0 / Rows);
        [tiles addObject:[NSValue valueWithRect:unit]];
        if (upper) [weights addObject:@(i % 2)];
    }
    layer.contentsRect = [tiles[0] rectValue];
    layer.opacity = upper ? 0 : 1;
    CAKeyframeAnimation *frames = [CAKeyframeAnimation animationWithKeyPath:@"contentsRect"];
    frames.values = tiles;
    frames.calculationMode = kCAAnimationDiscrete;
    frames.duration = 7;
    frames.repeatCount = HUGE_VALF;
    frames.beginTime = start;
    [layer addAnimation:frames forKey:@"pigment"];
    if (upper) {
        [weights addObject:@0];
        CAKeyframeAnimation *blend = [CAKeyframeAnimation animationWithKeyPath:@"opacity"];
        blend.values = weights;
        blend.calculationMode = kCAAnimationLinear;
        blend.duration = frames.duration;
        blend.repeatCount = HUGE_VALF;
        blend.beginTime = start;
        [layer addAnimation:blend forKey:@"blend"];
    }
    return layer;
}

static void updateTab(NSView<CCNotifyGlassCorners> *glass, GlassRect rect) {
    NSView *view = glass.contentView;
    if (!rect.tab || !pigmentImage) {
        if (view) glass.contentView = nil;
        return;
    }
    if (!view) {
        view = [[CCNotifyGlassHost alloc] initWithFrame:glass.bounds];
        view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        view.wantsLayer = YES;
        view.layer.masksToBounds = YES;
        CFTimeInterval start = CACurrentMediaTime() - fmod(NSMinY(rect.frame) * 0.017, 7);
        [view.layer addSublayer:paintLayer(NO, start)];
        [view.layer addSublayer:paintLayer(YES, start)];
        glass.contentView = view;
    }
    view.layer.cornerRadius = rect.radius;
    CGFloat width = fabs(rect.tab);
    CGFloat x = rect.tab < 0 ? NSWidth(rect.frame) - width : 0;
    for (CALayer *layer in view.layer.sublayers) {
        layer.frame = CGRectMake(x, 0, width, NSHeight(rect.frame));
    }
}

static BOOL arrayLength(napi_env env, napi_value value, uint32_t *length) {
    bool isArray = false;
    return napi_is_array(env, value, &isArray) == napi_ok && isArray &&
        napi_get_array_length(env, value, length) == napi_ok;
}

static BOOL readRect(napi_env env, napi_value row, GlassRect *rect) {
    uint32_t length;
    if (!arrayLength(env, row, &length) || (length != 6 && length != 7)) return NO;
    double values[7] = {0};
    for (uint32_t i = 0; i < length; i++) {
        napi_value value;
        if (napi_get_element(env, row, i, &value) != napi_ok ||
            napi_get_value_double(env, value, &values[i]) != napi_ok ||
            !isfinite(values[i]) || fabs(values[i]) > 65536) return NO;
    }
    if (values[2] < 0 || values[3] < 0 || values[4] < 0 || values[5] < 0 || values[5] > 1) return NO;
    rect->frame = NSMakeRect(values[0], values[1], values[2], values[3]);
    rect->radius = MIN(values[4], MIN(values[2], values[3]) / 2);
    rect->opacity = values[5];
    rect->tab = values[6];
    if (fabs(rect->tab) > MIN(64, values[2])) return NO;
    return YES;
}

static NSView *windowContent(napi_env env, napi_value handle) {
    bool buffer = false;
    void *bytes;
    size_t size;
    if (napi_is_buffer(env, handle, &buffer) != napi_ok || !buffer ||
        napi_get_buffer_info(env, handle, &bytes, &size) != napi_ok || size != sizeof(void *)) return nil;
    uintptr_t address = 0;
    memcpy(&address, bytes, sizeof(address));
    // Electron이 제공한 포인터를 현재 프로세스의 살아 있는 창과 대조한다.
    for (NSWindow *window in NSApp.windows) {
        NSView *content = window.contentView;
        if (content && (uintptr_t)(__bridge void *)content == address) return content;
    }
    return nil;
}

static int updateGlass(napi_env env, napi_callback_info info) {
    if (![NSThread isMainThread]) return -1;
    Class glassClass = NSClassFromString(@"NSGlassEffectView");
    if (!glassClass || ![glassClass instancesRespondToSelector:@selector(setCornerRadius:)]) return -1;
    napi_value args[2];
    size_t argc = 2;
    if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 2) return -1;
    NSView *content = windowContent(env, args[0]);
    uint32_t length = 0;
    if (!content || !arrayLength(env, args[1], &length) || length > MaxGlassViews) return -1;

    NSRect bounds = NSMakeRect(0, 0, NSWidth(content.bounds), NSHeight(content.bounds));
    GlassRect rects[MaxGlassViews];
    NSUInteger count = 0;
    for (uint32_t i = 0; i < length; i++) {
        napi_value row;
        GlassRect rect;
        if (napi_get_element(env, args[1], i, &row) != napi_ok || !readRect(env, row, &rect)) return -1;
        if (rect.opacity > 0 && NSIntersectsRect(bounds, rect.frame)) rects[count++] = rect;
    }

    CCNotifyGlassHost *host = nil;
    for (NSView *view in content.subviews) {
        if ([view isKindOfClass:[CCNotifyGlassHost class]]) {
            host = (CCNotifyGlassHost *)view;
            break;
        }
    }
    if (!count) {
        [host removeFromSuperview];
        return 0;
    }
    if (!host) {
        host = [[CCNotifyGlassHost alloc] initWithFrame:content.bounds];
        host.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        host.clipsToBounds = YES;
        [content addSubview:host positioned:NSWindowBelow relativeTo:nil];
    }
    NSArray<NSView *> *previous = host.subviews.copy;
    for (NSUInteger i = 0; i < count; i++) {
        GlassRect rect = rects[i];
        NSView<CCNotifyGlassCorners> *glass;
        if (i < previous.count) {
            glass = (id)previous[i];
        } else {
            glass = [[glassClass alloc] initWithFrame:rect.frame];
            [host addSubview:glass];
        }
        if (!NSEqualRects(glass.frame, rect.frame)) glass.frame = rect.frame;
        if (glass.cornerRadius != rect.radius) glass.cornerRadius = rect.radius;
        if (glass.alphaValue != rect.opacity) glass.alphaValue = rect.opacity;
        [CATransaction begin];
        [CATransaction setDisableActions:YES];
        @try { updateTab(glass, rect); }
        @finally { [CATransaction commit]; }
    }
    for (NSUInteger i = count; i < previous.count; i++) [previous[i] removeFromSuperview];
    return (int)count;
}

static napi_value update(napi_env env, napi_callback_info info) {
    int count = -1;
    @autoreleasepool {
        @try {
            if (@available(macOS 26.0, *)) count = updateGlass(env, info);
        } @catch (NSException *exception) {
            count = -1;
        }
    }
    napi_value result;
    napi_create_int32(env, count, &result);
    return result;
}

NAPI_MODULE_INIT() {
    napi_value method;
    if (napi_create_function(env, "loadPigment", NAPI_AUTO_LENGTH, loadPigment, NULL, &method) != napi_ok ||
        napi_set_named_property(env, exports, "loadPigment", method) != napi_ok) return NULL;
    if (napi_create_function(env, "update", NAPI_AUTO_LENGTH, update, NULL, &method) != napi_ok ||
        napi_set_named_property(env, exports, "update", method) != napi_ok) return NULL;
    return exports;
}
