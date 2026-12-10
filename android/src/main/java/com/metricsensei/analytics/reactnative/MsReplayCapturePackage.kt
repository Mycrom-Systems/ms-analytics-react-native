// Registers the replay capture module with React Native. Autolinking finds this class and adds it to the app's
// package list; nothing else is needed in the app's own code.
package com.metricsensei.analytics.reactnative

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

/** The package that provides MsReplayCapture (one native module, no views). */
class MsReplayCapturePackage : ReactPackage {
    /** The module list: just the replay capture module. */
    override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> =
        listOf(MsReplayCaptureModule(reactContext))

    /** This package has no native views. */
    override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}
