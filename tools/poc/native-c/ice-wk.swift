import AppKit
import WebKit

final class TestApp: NSObject, NSApplicationDelegate {
    var window: NSWindow?
    var view: WKWebView?
    func applicationDidFinishLaunching(_ notification: Notification) {
        let config = WKWebViewConfiguration()
        config.mediaTypesRequiringUserActionForPlayback = []
        let view = WKWebView(frame: NSRect(x: 0, y: 0, width: 800, height: 600), configuration: config)
        let window = NSWindow(contentRect: view.frame, styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "本机 ICE 隔离诊断"
        window.contentView = view
        window.makeKeyAndOrderFront(nil)
        self.window = window
        self.view = view
        view.load(URLRequest(url: URL(string: "http://127.0.0.1:39110/?client=wk")!))
    }
}

let app = NSApplication.shared
let delegate = TestApp()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
