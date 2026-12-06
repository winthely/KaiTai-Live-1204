import AppKit
import WebKit

final class TestApp: NSObject, NSApplicationDelegate, WKScriptMessageHandler {
    var windows: [NSWindow] = []
    var views: [WKWebView] = []
    func applicationDidFinishLaunching(_ notification: Notification) {
        openWindow("wk1")
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "testOpen", message.body as? String == "open", views.count == 1 {
            openWindow("wk2")
        }
    }
    private func openWindow(_ client: String) {
            let config = WKWebViewConfiguration()
            config.userContentController.add(self, name: "testOpen")
            config.mediaTypesRequiringUserActionForPlayback = []
            let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 800, height: 600), configuration: config)
            let window = NSWindow(contentRect: view.frame, styleMask: [.titled, .closable], backing: .buffered, defer: false)
            window.title = "本机 ICE 交接诊断 \(client)"
            window.contentView = view
            window.makeKeyAndOrderFront(nil)
            windows.append(window)
            views.append(view)
            view.load(URLRequest(url: URL(string: "http://127.0.0.1:39110/?client=\(client)")!))
    }
}

let app = NSApplication.shared
let delegate = TestApp()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
