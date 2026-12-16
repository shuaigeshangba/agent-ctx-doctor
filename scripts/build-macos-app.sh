#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="${1:-$(cd "$REPO_DIR/.." && pwd)}"
APP_NAME="AI健康小医生.app"
APP_BUNDLE="$OUT_DIR/$APP_NAME"
SWIFT_CACHE="/tmp/agent-ctx-swift-cache"

echo "🔨 Compiling native macOS Always-on-Top Floating App: $APP_BUNDLE ..."
rm -rf "$APP_BUNDLE"
mkdir -p "$APP_BUNDLE/Contents/MacOS"
mkdir -p "$APP_BUNDLE/Contents/Resources/app"

# 1. Compile native AppKit + WebKit Floating HUD executable
swiftc -O -module-cache-path "$SWIFT_CACHE" \
  "$REPO_DIR/desktop/macos/FloatingDoctorApp.swift" \
  -framework Cocoa -framework WebKit \
  -o "$APP_BUNDLE/Contents/MacOS/AIHealthDoctor"

# 2. Precompile Apple Silicon CPU/GPU/NAND thermal sensor reader
cat > /tmp/apple_sensors_build.swift << 'EOF'
import Foundation
import IOKit.hid

typealias CreateFn = @convention(c) (CFAllocator?) -> IOHIDEventSystemClient?
typealias SetMatchFn = @convention(c) (IOHIDEventSystemClient, CFDictionary) -> Void
typealias CopyServicesFn = @convention(c) (IOHIDEventSystemClient) -> CFArray?
typealias CopyPropFn = @convention(c) (IOHIDServiceClient, CFString) -> CFTypeRef?
typealias CopyEventFn = @convention(c) (IOHIDServiceClient, Int64, Int32, Int64) -> UnsafeRawPointer?
typealias GetFloatFn = @convention(c) (UnsafeRawPointer, Int32) -> Double

var cpuTemps: [Double] = []
var gpuTemps: [Double] = []
var nandTemps: [Double] = []

if let h = dlopen("/System/Library/Frameworks/IOKit.framework/IOKit", RTLD_NOW),
   let pCreate = dlsym(h, "IOHIDEventSystemClientCreate"),
   let pMatch = dlsym(h, "IOHIDEventSystemClientSetMatching"),
   let pCopySvc = dlsym(h, "IOHIDEventSystemClientCopyServices"),
   let pCopyProp = dlsym(h, "IOHIDServiceClientCopyProperty"),
   let pCopyEvt = dlsym(h, "IOHIDServiceClientCopyEvent"),
   let pGetFlt = dlsym(h, "IOHIDEventGetFloatValue") {
    let create = unsafeBitCast(pCreate, to: CreateFn.self)
    let setMatch = unsafeBitCast(pMatch, to: SetMatchFn.self)
    let copySvc = unsafeBitCast(pCopySvc, to: CopyServicesFn.self)
    let copyProp = unsafeBitCast(pCopyProp, to: CopyPropFn.self)
    let copyEvt = unsafeBitCast(pCopyEvt, to: CopyEventFn.self)
    let getFlt = unsafeBitCast(pGetFlt, to: GetFloatFn.self)
    if let client = create(kCFAllocatorDefault) {
        let match: [String: Any] = ["PrimaryUsagePage": 0xff00, "PrimaryUsage": 5]
        setMatch(client, match as CFDictionary)
        if let services = copySvc(client) as? [IOHIDServiceClient] {
            for svc in services {
                let name = ((copyProp(svc, "Product" as CFString) as? String) ?? "").lowercased()
                if let ev = copyEvt(svc, 15, 0, 0) {
                    let t = getFlt(ev, 15 << 16)
                    if t > 10 && t < 125 {
                        if name.contains("nand") || name.contains("ssd") { nandTemps.append(t) }
                        else if name.contains("tp1g") || name.contains("tp2g") || name.contains("tp3g") || name.contains("gpu") { gpuTemps.append(t) }
                        else if name.contains("tdie") || name.contains("pacc") || name.contains("eacc") || name.contains("cpu") { cpuTemps.append(t) }
                    }
                }
            }
        }
    }
}
func avg(_ arr: [Double]) -> String {
    guard !arr.isEmpty else { return "null" }
    return String(format: "%.1f", arr.reduce(0, +) / Double(arr.count))
}
let ts = ProcessInfo.processInfo.thermalState.rawValue
print("{\"cpuTempC\":\(avg(cpuTemps)),\"gpuTempC\":\(avg(gpuTemps)),\"nandTempC\":\(avg(nandTemps)),\"thermalState\":\(ts)}")
EOF

swiftc -O -module-cache-path "$SWIFT_CACHE" /tmp/apple_sensors_build.swift -o "$APP_BUNDLE/Contents/MacOS/apple-sensors"

# 3. Bundle self-contained Node engine files inside Contents/Resources/app
cp -R "$REPO_DIR/bin" "$REPO_DIR/src" "$REPO_DIR/package.json" "$APP_BUNDLE/Contents/Resources/app/"

# 4. Generate custom macOS AppIcon.icns directly via pure Python ICNS container builder
APP_ICNS="$APP_BUNDLE/Contents/Resources/AppIcon.icns"
python3 - "$APP_ICNS" << 'PYEOF'
import io, struct, sys
from PIL import Image, ImageDraw

out_path = sys.argv[1]
size = 1024
img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
draw = ImageDraw.Draw(img)

draw.rounded_rectangle((64, 64, size - 64, size - 64), radius=215, fill=(11, 16, 30, 255), outline=(56, 189, 248, 235), width=20)
draw.arc((205, 205, size - 205, size - 205), start=-60, end=235, fill=(16, 185, 129, 255), width=70)
draw.arc((205, 205, size - 205, size - 205), start=248, end=292, fill=(56, 189, 248, 255), width=70)
draw.rounded_rectangle((472, 355, 552, 669), radius=28, fill=(241, 245, 249, 255))
draw.rounded_rectangle((355, 472, 669, 552), radius=28, fill=(241, 245, 249, 255))

chunks = []
for px, ostype in [(128, b"ic07"), (256, b"ic08"), (512, b"ic09"), (1024, b"ic10")]:
    buf = io.BytesIO()
    img.resize((px, px), Image.Resampling.LANCZOS).save(buf, format="PNG")
    png_bytes = buf.getvalue()
    chunks.append(ostype + struct.pack(">I", 8 + len(png_bytes)) + png_bytes)

body = b"".join(chunks)
with open(out_path, "wb") as f:
    f.write(b"icns" + struct.pack(">I", 8 + len(body)) + body)
PYEOF

# 5. Write Info.plist
cat > "$APP_BUNDLE/Contents/Info.plist" << 'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDisplayName</key>
  <string>AI健康小医生</string>
  <key>CFBundleExecutable</key>
  <string>AIHealthDoctor</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>com.agentctxdoctor.floatinghud</string>
  <key>CFBundleName</key>
  <string>AI健康小医生</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.3.0</string>
  <key>CFBundleVersion</key>
  <string>3</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
PLIST

echo "✅ Successfully built: $APP_BUNDLE"
