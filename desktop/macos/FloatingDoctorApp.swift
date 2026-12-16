import Cocoa
import WebKit

final class BridgeHandler: NSObject, WKScriptMessageHandler {
    weak var controller: AppDelegate?
    init(controller: AppDelegate) {
        self.controller = controller
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let dict = message.body as? [String: Any],
              let type = dict["type"] as? String else { return }
        DispatchQueue.main.async {
            self.controller?.handleBridgeMessage(type: type, payload: dict)
        }
    }
}

final class FloatingPanelWindow: NSWindow {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    var window: FloatingPanelWindow!
    var webView: WKWebView!
    var statusItem: NSStatusItem!
    var backendProcess: Process?
    var isPinned: Bool = true
    var serverUrl: String?

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMenuBar()
        setupFloatingWindow()
        startEmbeddedNodeBackend()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showFloatingWindow()
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        if let proc = backendProcess, proc.isRunning {
            proc.terminate()
        }
    }

    private func setupMenuBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let btn = statusItem.button {
            btn.title = "🩺 --"
            btn.font = NSFont.monospacedDigitSystemFont(ofSize: 12.5, weight: .semibold)
            btn.target = self
            btn.action = #selector(statusBarClicked(_:))
            btn.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }
    }

    @objc private func statusBarClicked(_ sender: NSStatusBarButton) {
        guard let event = NSApp.currentEvent else {
            toggleWindowVisibility()
            return
        }
        if event.type == .rightMouseUp {
            let menu = NSMenu()
            menu.addItem(NSMenuItem(title: window.isVisible ? "隐藏悬浮窗" : "显示悬浮窗", action: #selector(toggleWindowVisibility), keyEquivalent: ""))
            let pinItem = NSMenuItem(title: isPinned ? "取消最前端置顶" : "开启最前端置顶", action: #selector(togglePinFromMenu), keyEquivalent: "")
            menu.addItem(pinItem)
            menu.addItem(NSMenuItem.separator())
            menu.addItem(NSMenuItem(title: "退出 AI健康小医生", action: #selector(quitApp), keyEquivalent: "q"))
            statusItem.menu = menu
            statusItem.button?.performClick(nil)
            statusItem.menu = nil
        } else {
            toggleWindowVisibility()
        }
    }

    @objc private func toggleWindowVisibility() {
        if window.isVisible {
            window.orderOut(nil)
        } else {
            showFloatingWindow()
        }
    }

    private func showFloatingWindow() {
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    @objc private func togglePinFromMenu() {
        setPinned(!isPinned)
    }

    @objc private func quitApp() {
        NSApp.terminate(nil)
    }

    private func setPinned(_ pinned: Bool) {
        isPinned = pinned
        window.level = pinned ? .floating : .normal
    }

    private func setupFloatingWindow() {
        let initialWidth: CGFloat = 396
        let initialHeight: CGFloat = 330
        let screenFrame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let originX = screenFrame.maxX - initialWidth - 20
        let originY = screenFrame.maxY - initialHeight - 16
        let rect = NSRect(x: originX, y: originY, width: initialWidth, height: initialHeight)

        window = FloatingPanelWindow(
            contentRect: rect,
            styleMask: [.titled, .closable, .miniaturizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "agent-ctx-doctor"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.isOpaque = false
        window.backgroundColor = .clear
        window.hasShadow = true
        window.level = .floating
        window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        window.isMovableByWindowBackground = true
        window.delegate = self

        let contentConfig = WKWebViewConfiguration()
        let userController = WKUserContentController()
        userController.add(BridgeHandler(controller: self), name: "nativeApp")
        contentConfig.userContentController = userController

        webView = WKWebView(frame: NSRect(x: 0, y: 0, width: initialWidth, height: initialHeight), configuration: contentConfig)
        webView.autoresizingMask = [.width, .height]
        webView.setValue(false, forKey: "drawsBackground")

        let container = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: initialWidth, height: initialHeight))
        container.autoresizingMask = [.width, .height]
        container.material = .hudWindow
        container.blendingMode = .behindWindow
        container.state = .active
        container.wantsLayer = true
        container.layer?.cornerRadius = 18
        container.layer?.masksToBounds = true
        container.addSubview(webView)

        window.contentView = container
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
    }

    // Close button hides to menu bar so monitor stays alive until Quit
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        window.orderOut(nil)
        return false
    }

    func handleBridgeMessage(type: String, payload: [String: Any]) {
        switch type {
        case "setAlwaysOnTop":
            if let p = payload["pinned"] as? Bool {
                setPinned(p)
            }
        case "dragWindow":
            if let ev = NSApp.currentEvent {
                window.performDrag(with: ev)
            }
        case "resize":
            guard let w = payload["width"] as? CGFloat,
                  let h = payload["height"] as? CGFloat else { return }
            var frame = window.frame
            let topY = frame.maxY
            let rightX = frame.maxX
            frame.size = NSSize(width: w, height: h)
            frame.origin.y = max(20, topY - h)
            frame.origin.x = max(16, rightX - w)
            window.setFrame(frame, display: true, animate: true)
        case "updateBadge":
            let score = payload["score"] as? Int ?? 0
            let urgent = payload["urgentCount"] as? Int ?? 0
            let icon = urgent > 0 ? "⚠️" : "🩺"
            statusItem.button?.title = "\(icon) \(score)"
        case "pickFolder":
            let panel = NSOpenPanel()
            panel.title = "选择要体检的代码工程或游戏目录"
            panel.canChooseDirectories = true
            panel.canChooseFiles = false
            panel.allowsMultipleSelection = false
            panel.level = NSWindow.Level(rawValue: window.level.rawValue + 1)
            if let cur = payload["currentDir"] as? String, !cur.isEmpty {
                panel.directoryURL = URL(fileURLWithPath: cur)
            }
            if panel.runModal() == .OK, let url = panel.url {
                if let data = try? JSONSerialization.data(withJSONObject: [url.path]),
                   let arrJson = String(data: data, encoding: .utf8) {
                    webView.evaluateJavaScript("window.__onNativeFolderPicked((\(arrJson))[0]);", completionHandler: nil)
                }
            }
        default:
            break
        }
    }

    private func findNodeBinary() -> String {
        let candidates = [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "/usr/bin/node"
        ]
        for c in candidates where FileManager.default.isExecutableFile(atPath: c) {
            return c
        }
        // Check ~/.nvm
        let nvmBase = (NSHomeDirectory() as NSString).appendingPathComponent(".nvm/versions/node")
        if let versions = try? FileManager.default.contentsOfDirectory(atPath: nvmBase).sorted().reversed() {
            for v in versions {
                let p = ((nvmBase as NSString).appendingPathComponent(v) as NSString).appendingPathComponent("bin/node")
                if FileManager.default.isExecutableFile(atPath: p) {
                    return p
                }
            }
        }
        return "/usr/bin/env"
    }

    private func startEmbeddedNodeBackend() {
        let bundle = Bundle.main
        let execDir = (bundle.executablePath as NSString?)?.deletingLastPathComponent ?? ""
        let sensorBin = (execDir as NSString).appendingPathComponent("apple-sensors")
        let bundledCli = ((bundle.resourcePath ?? "") as NSString).appendingPathComponent("app/bin/cli.js")

        // Prefer live workspace repo if adjacent, otherwise bundled app inside Resources/app
        let appParent = (((bundle.bundlePath as NSString).deletingLastPathComponent) as NSString).appendingPathComponent("agent-ctx-doctor/bin/cli.js")
        let cliPath = FileManager.default.fileExists(atPath: appParent) ? appParent : bundledCli
        let defaultWorkspace = (cliPath as NSString).deletingLastPathComponent.replacingOccurrences(of: "/bin", with: "")

        let nodeBin = findNodeBinary()
        let proc = Process()
        if nodeBin == "/usr/bin/env" {
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/env")
            proc.arguments = ["node", cliPath, "ui", "--port", "0", "--no-open", "-d", defaultWorkspace]
        } else {
            proc.executableURL = URL(fileURLWithPath: nodeBin)
            proc.arguments = [cliPath, "ui", "--port", "0", "--no-open", "-d", defaultWorkspace]
        }

        var env = ProcessInfo.processInfo.environment
        env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
        env["NO_COLOR"] = "1"
        if FileManager.default.isExecutableFile(atPath: sensorBin) {
            env["CTX_DOCTOR_SENSOR_BIN"] = sensorBin
        }
        proc.environment = env

        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = pipe

        pipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty, let str = String(data: data, encoding: .utf8) else { return }
            if self?.serverUrl == nil,
               let range = str.range(of: "http://127\\.0\\.0\\.1:\\d+", options: .regularExpression) {
                let found = String(str[range])
                self?.serverUrl = found
                DispatchQueue.main.async {
                    if let u = URL(string: "\(found)/?native=1") {
                        self?.webView.load(URLRequest(url: u))
                    }
                }
            }
        }

        do {
            try proc.run()
            self.backendProcess = proc
        } catch {
            let html = "<html><body style='background:#0b0f19;color:#f43f5e;font-family:sans-serif;padding:20px'>Failed to start Node.js (>=18): \(error.localizedDescription)</body></html>"
            webView.loadHTMLString(html, baseURL: nil)
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
