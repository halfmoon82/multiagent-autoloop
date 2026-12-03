# Native scanner dependencies

Gradle coordinates are pinned in `gradle-dependencies.gradle`. No Google Mobile
Services, Huawei account, or remote recognition service is used for scanning.

| Component | Version | Source | License |
| --- | --- | --- | --- |
| JourneyApps ZXing Android Embedded | 4.3.0 | https://github.com/journeyapps/zxing-android-embedded/tree/v4.3.0 | Apache-2.0, Copyright Journey Mobile, Inc. |
| ZXing core | 3.5.3 | https://github.com/zxing/zxing/tree/zxing-3.5.3 | Apache-2.0, Copyright ZXing authors |
| AndroidX ExifInterface | 1.3.7 | https://developer.android.com/jetpack/androidx/releases/exifinterface | Apache-2.0, Copyright Android Open Source Project |
| desugar_jdk_libs | 2.0.4 | https://github.com/google/desugar_jdk_libs/tree/2.0.4 | GPLv2 with Classpath Exception; bundled additional licenses in the Maven artifact |

JourneyApps supplies `CaptureActivity`, `ScanOptions`, and `ScanIntentResult`;
ZXing core supplies QR detection and static image decoding. Our plugin and image
resource management are local integration code; no upstream source is vendored.
Dependency AAR/JAR license metadata remains in the resolved artifacts. The shared
Apache-2.0 license text is also present at `../www/vendor/jsqr.LICENSE`.

ZXing core 3.5.3 overrides JourneyApps' 3.4.1 default explicitly. API 23 support
requires `coreLibraryDesugaringEnabled` and desugar_jdk_libs in both packaging and
compile-only CI. `merge-native-gradle.mjs` is shared by those two paths.
