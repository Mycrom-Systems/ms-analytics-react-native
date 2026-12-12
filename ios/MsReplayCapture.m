// The Objective-C bridge for MsReplayCapture.swift: it tells React Native the module's name and its one method,
// capture (a promise). The work is all in the Swift file.
#import <React/RCTBridgeModule.h>

@interface RCT_EXTERN_MODULE(MsReplayCapture, NSObject)

/// capture(): resolves with the current screen as a wireframe frame (already masked), or null.
RCT_EXTERN_METHOD(capture:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)

@end
