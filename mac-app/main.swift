import AppKit
import WebKit
import Network
import CryptoKit

// Persist only selected lifecycle metadata; never accept URLs, credentials or error text.
private enum WatchHandoffTrace {
    static var windowID = ""
    static var sessionTag = ""
    static func begin(_ context: [String: Any]?) {
        windowID = UUID().uuidString
        let value = context?["sessionId"] as? String ?? ""
        sessionTag = value.isEmpty ? "" : SHA256.hash(data: Data(value.utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
        record("handoff_started")
    }
    static func record(_ event: String, fields: [String: Any] = [:]) {
        let base = ProcessInfo.processInfo.environment["KAITAI_HANDOFF_LOG_DIR"].map { URL(fileURLWithPath: $0, isDirectory: true) }
            ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/IPTVWeb/diagnostics", isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            let file = base.appendingPathComponent("watch-handoff.jsonl")
            if !FileManager.default.fileExists(atPath: file.path) {
                FileManager.default.createFile(atPath: file.path, contents: nil, attributes: [.posixPermissions: 0o600])
            }
            var entry: [String: Any] = ["event": event, "timestamp": ISO8601DateFormatter().string(from: Date()),
                                        "window_id": windowID, "session_id_hash": sessionTag]
            for (key, value) in fields { entry[key] = value }
            let data = try JSONSerialization.data(withJSONObject: entry, options: [.sortedKeys])
            let handle = try FileHandle(forWritingTo: file)
            defer { try? handle.close() }
            try handle.seekToEnd(); try handle.write(contentsOf: data); try handle.write(contentsOf: Data([10]))
        } catch { NSLog("[IPTV] 交接诊断写入失败") }
    }
}

// MARK: - 极简静态文件服务（只绑 127.0.0.1，进程退出即消失）

final class StaticServer {
    private let queue = DispatchQueue(label: "iptv.static.server")
    private var listener: NWListener?
    private let root: URL
    /// 覆盖目录：/playlists/ 下的文件优先从这里读。
    /// app 打包后 Resources 是只读的，更新下来的列表只能写到用户目录，
    /// 用覆盖层就不用把整个站点复制出去。
    private let overlay: URL?
    private(set) var port: UInt16 = 0

    init(root: URL, overlay: URL? = nil) {
        self.root = root
        self.overlay = overlay
    }

    func start() throws -> UInt16 {
        // 固定端口优先：WebView 的 origin 是 http://127.0.0.1:<port>，端口一变 origin 就变，
        // localStorage 里的设置（主题、画质档、密度、只看收藏…）会整片失效 ——
        // 表现为「改过的设置重启就回默认」。这个是实测踩到的（2026-11-30）。
        // 端口被别的程序占用时退回随机端口：功能照常，只是设置重新开始记。
        if let p = try? listen(fixedPort: StaticServer.preferredPort) { return p }
        NSLog("[IPTV] 固定端口 \(StaticServer.preferredPort) 不可用，退回随机端口")
        return try listen(fixedPort: nil)
    }

    /// 39107 是随手挑的高位端口，避开常用服务
    private static let preferredPort: UInt16 = 39107

    private func listen(fixedPort: UInt16?) throws -> UInt16 {
        let params = NWParameters.tcp
        params.allowLocalEndpointReuse = true
        let endpointPort: NWEndpoint.Port = fixedPort.flatMap { NWEndpoint.Port(rawValue: $0) } ?? .any
        params.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: endpointPort)

        let listener = try NWListener(using: params)
        let ready = DispatchSemaphore(value: 0)
        var bound: UInt16 = 0

        listener.stateUpdateHandler = { state in
            switch state {
            case .ready:
                if let p = listener.port { bound = p.rawValue }
                ready.signal()
            case .failed, .cancelled:
                ready.signal()
            default:
                break
            }
        }
        listener.newConnectionHandler = { [weak self] conn in
            self?.handle(conn)
        }
        listener.start(queue: queue)
        _ = ready.wait(timeout: .now() + 3)

        guard bound > 0 else {
            listener.cancel()
            throw NSError(domain: "iptv", code: 1,
                          userInfo: [NSLocalizedDescriptionKey: "无法监听 127.0.0.1"])
        }
        self.listener = listener
        self.port = bound
        return bound
    }

    func stop() {
        listener?.cancel()
        listener = nil
        port = 0
    }

    private func handle(_ conn: NWConnection) {
        conn.start(queue: queue)
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, _, _ in
            guard let self else { conn.cancel(); return }
            guard let data, let text = String(data: data, encoding: .utf8) else {
                conn.cancel(); return
            }

            // 解析请求行 "GET /path HTTP/1.1"：只取路径、去掉 query。
            // 目录穿越（..）一律退回首页 —— 这个服务只绑 127.0.0.1，但仍不该能读到站点外的文件。
            // 注意顺序：先解码 %2e%2e 再判断，否则 "../" 编码后能绕过检查。
            let requestLine = text.split(separator: "\r\n").first.map(String.init) ?? ""
            var path = requestLine.split(separator: " ").dropFirst().first.map(String.init) ?? "/"

            // EPG 中继代理：/epgrelay?u=<encoded url> —— http EPG 源（如老张
            // epg.51zmt.top，无 CORS 头）在 WebView 里 fetch 会被拦，App 进程内
            // URLSession 没有这个限制，代拉回写并补 CORS 头。
            if path.hasPrefix("/epgrelay?u=") {
                let enc = String(path.dropFirst("/epgrelay?u=".count))
                if let target = URL(string: enc.removingPercentEncoding ?? enc), let host = target.host {
                    // 通用规则：只放行公网地址。私网/回环一律拒绝——本服务绑
                    // 127.0.0.1，不能被网页当跳板探测内网（SSRF）。用户自定义源
                    // 清单头的 EPG host 不可预知，硬编码白名单会漏（2026-12-02
                    // WUSI321 的 http 裸 IP 就漏了，导致全没节目单），改黑名单私网。
                    let privatePattern = "^(localhost|127\\.|10\\.|192\\.168\\.|169\\.254\\.|0\\.0\\.0\\.0|\\[?::1\\]?|172\\.(1[6-9]|2[0-9]|3[01])\\.|[fF][cCdD])"
                    let isPrivate = host.range(of: privatePattern, options: .regularExpression) != nil
                    if !isPrivate {
                        Task {
                            do {
                                var req = URLRequest(url: target)
                                req.timeoutInterval = 60
                                let (data, _) = try await URLSession.shared.data(for: req)
                                Self.respond(conn, response: YspRelay.Response(
                                    status: 200,
                                    headers: ["Content-Type": "text/xml; charset=utf-8",
                                              "Cache-Control": "no-store",
                                              "Access-Control-Allow-Origin": "*"],
                                    body: data))
                            } catch {
                                Self.respond(conn, response: YspRelay.Response(
                                    status: 502,
                                    headers: ["Content-Type": "text/plain"],
                                    body: Data("epg relay error".utf8)))
                            }
                        }
                        return
                    }
                }
            }

            if let q = path.firstIndex(of: "?") { path = String(path[path.startIndex..<q]) }
            if path == "/" { path = "/index.html" }
            path = path.removingPercentEncoding ?? path
            if path.contains("..") { path = "/index.html" }

            // 央视频中继：/ysp/<频道>.m3u8 与 /seg/<频道>/<sid>.ts 由进程内中继直接答，
            // 不落文件。它要发上游请求，所以响应在回调里回写；返回 true 表示这条路已经
            // 被接管，不能再往下走静态文件分支（否则会去磁盘找一个不存在的文件）。
            if YspRelay.shared.handle(path: path, completion: { response in
                Self.respond(conn, response: response)
            }) {
                return
            }

            let rel = String(path.dropFirst())
            var fileURL = self.root.appendingPathComponent(rel)
            // 更新下来的列表放用户目录，优先命中
            if rel.hasPrefix("playlists/"), let overlay = self.overlay {
                let candidate = overlay.appendingPathComponent(rel)
                if FileManager.default.fileExists(atPath: candidate.path) {
                    fileURL = candidate
                }
            }
            let exists = FileManager.default.fileExists(atPath: fileURL.path)

            let status = exists ? "200 OK" : "404 Not Found"
            let body = exists ? ((try? Data(contentsOf: fileURL)) ?? Data()) : Data("not found".utf8)

            let header = [
                "HTTP/1.1 \(status)",
                "Content-Type: \(Self.mimeType(fileURL.pathExtension))",
                "Content-Length: \(body.count)",
                "Cache-Control: no-store",
                "Access-Control-Allow-Origin: *",
                "Connection: close",
                "", ""
            ].joined(separator: "\r\n")

            var out = Data(header.utf8)
            out.append(body)

            conn.send(content: out, completion: .contentProcessed { _ in conn.cancel() })
        }
    }

    /// 统一回写：静态文件与中继共用同一套响应头
    private static func respond(_ conn: NWConnection, response: YspRelay.Response) {
        var lines = [
            "HTTP/1.1 \(response.status) \(response.status == 200 ? "OK" : "Error")",
            "Content-Length: \(response.body.count)",
            "Cache-Control: no-store",
            "Access-Control-Allow-Origin: *",
            "Connection: close",
        ]
        for (key, value) in response.headers {
            lines.append("\(key): \(value)")
        }
        lines.append("")
        lines.append("")

        var out = Data(lines.joined(separator: "\r\n").utf8)
        out.append(response.body)
        conn.send(content: out, completion: .contentProcessed { _ in conn.cancel() })
    }

    private static func mimeType(_ ext: String) -> String {
        switch ext.lowercased() {
        case "html", "htm": return "text/html; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "js", "mjs": return "application/javascript; charset=utf-8"
        case "json": return "application/json; charset=utf-8"
        case "m3u", "m3u8": return "application/vnd.apple.mpegurl"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "svg": return "image/svg+xml"
        case "ico": return "image/x-icon"
        default: return "application/octet-stream"
        }
    }
}

// MARK: - 外部播放器适配层
//
// app 内的 WKWebView 只能播 HLS / MP4；FLV、RTMP、组播这些必须交给原生播放器。
// 不绑死某一个：按 IINA → VLC → mpv 的顺序找第一个装了的，都没有就如实告诉前端。
// 迁移到新机器时，装其中任意一个即可，不用改代码。

struct ExternalPlayer {
    let name: String
    let bundleID: String
    /// IINA 支持 iina://weblink?url= 这种 scheme，比传命令行参数可靠
    let urlScheme: String?
}

enum PlayerBridge {
    static let candidates: [ExternalPlayer] = [
        ExternalPlayer(name: "IINA", bundleID: "com.colliderli.iina", urlScheme: "iina"),
        ExternalPlayer(name: "VLC", bundleID: "org.videolan.vlc", urlScheme: nil),
        ExternalPlayer(name: "mpv", bundleID: "io.mpv", urlScheme: nil),
    ]

    static func installed() -> [ExternalPlayer] {
        candidates.filter {
            NSWorkspace.shared.urlForApplication(withBundleIdentifier: $0.bundleID) != nil
        }
    }

    /// 返回实际使用的播放器名；找不到可用的返回 nil
    @discardableResult
    static func open(_ raw: String) -> String? {
        // 只校验能不能构成 URL，不做绑定：下面各分支都用原始字符串，绑定出来的 url 用不上
        guard !raw.isEmpty, URL(string: raw) != nil else { return nil }

        for p in installed() {
            if let scheme = p.urlScheme,
               let enc = raw.addingPercentEncoding(withAllowedCharacters: .alphanumerics),
               let deep = URL(string: "\(scheme)://weblink?url=\(enc)") {
                NSWorkspace.shared.open(deep)
                return p.name
            }
            if let appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: p.bundleID) {
                let cfg = NSWorkspace.OpenConfiguration()
                cfg.arguments = [raw]
                NSWorkspace.shared.openApplication(at: appURL, configuration: cfg) { _, err in
                    if let err { NSLog("[IPTV] 启动播放器失败: %@", err.localizedDescription) }
                }
                return p.name
            }
        }
        return nil
    }
}

// MARK: - JS ↔ 原生 桥

/// 剪贴板快捷键兜底（2026-12-02）：一级「编辑」菜单已按用户要求移除，
/// 而 WKWebView 输入框的 ⌘X/⌘C/⌘V/⌘A 依赖标准编辑菜单项走响应链，
/// 没了菜单这些键就全废。这里在 performKeyEquivalent 手动转发，
/// 行为与原菜单项（NSText.copy/paste 等 target=nil）完全一致。
/// 注意：⌘C/⌘V/⌘A/⌘X 不在 cmdShortcut 拦截表里，两条路不会打架。
final class EditingWebView: WKWebView {
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let m = event.modifierFlags.intersection([.command, .shift, .option, .control])
        if m == .command, let c = event.charactersIgnoringModifiers {
            let sel: Selector?
            switch c.lowercased() {
            case "x": sel = #selector(NSText.cut(_:))
            case "c": sel = #selector(NSText.copy(_:))
            case "v": sel = #selector(NSText.paste(_:))
            case "a": sel = #selector(NSText.selectAll(_:))
            default:  sel = nil
            }
            if let sel, NSApp.sendAction(sel, to: nil, from: self) { return true }
        }
        return super.performKeyEquivalent(with: event)
    }
}

/// WKUIDelegate：媒体权限自动放行（2026-12-03「一起看」）。
/// 没有它，getUserMedia（麦克风）请求会静默挂起 —— WebKit 默认没有 UIDelegate 时
/// 不弹授权框也不回调，语音连麦永远没画面没声音。App 内 origin 是 127.0.0.1，
/// 属于安全上下文，getUserMedia 可用；这里把 capturedMedia 类型一律授予。
/// 只授麦克风/摄像头，不涉及其他 UI 委托行为。
final class MediaPermissionUIDelegate: NSObject, WKUIDelegate {
    func webView(_ webView: WKWebView,
                 requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo,
                 type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(.grant)
    }
}

// MARK: - 一起看 · 独立会议窗口（共享模式，原型屏4：腾讯会议式浅窗）
/// 主程序网页发 {action:"watch-win", url:...} 弹出，op:"close" 关闭。
/// 会议窗口自己持有 WKWebView（meeting.html），LiveKit 连接只活在窗口里，
/// 主程序让位继续播节目；窗口关掉后主程序通过 /api/room 轮询回接。
final class MeetingWindowController: NSObject, NSWindowDelegate, WKNavigationDelegate {
    private(set) var window: NSWindow?
    private var webView: EditingWebView?
    private var mediaDelegate: MediaPermissionUIDelegate?
    private var closeInProgress = false
    private var allowClose = false
    private var handoffReady = false
    var isHandoffReady: Bool { handoffReady && window != nil && !closeInProgress }
    private var handoffAttempt = UUID()

    /// 会议网页 → 原生：目前只有 {action:"watch-win", op:"close"}（离开房间关窗）
    final class Bridge: NSObject, WKScriptMessageHandlerWithReply {
        static let name = "iptv"
        var onClose: (() -> Void)?
        var onNeedCurrent: (() -> Void)?
        var onFocusMain: (() -> Void)?
        var onControl: (([String: Any]) -> Void)?
        var onReady: (() -> Void)?
        var onFailure: (() -> Void)?
        weak var target: WKWebView?
        var expectedURL: URL?
        var pendingContext: [String: Any]?
        var contextConsumed = false
        var contextDeadline: Date = .distantPast
        func userContentController(_ ucc: WKUserContentController,
                                   didReceive message: WKScriptMessage,
                                   replyHandler: @escaping (Any?, String?) -> Void) {
            let reply: (Any?, String?) -> Void = { p, e in DispatchQueue.main.async { replyHandler(p, e) } }
            guard let body = message.body as? [String: Any],
                  body["action"] as? String == "watch-win" else { reply(nil, "unsupported"); return }
            guard message.frameInfo.isMainFrame, let sourceView = message.webView,
                  let target = target, sourceView === target,
                  let expected = expectedURL, let actual = message.frameInfo.request.url,
                  actual.scheme == expected.scheme, actual.host == expected.host,
                  actual.port == expected.port, actual.path == expected.path,
                  actual.query == nil, actual.fragment == nil else { reply(nil, "invalid window"); return }
            if body["op"] as? String == "consume-session" {
                guard Date() < contextDeadline, let context = pendingContext else {
                    pendingContext = nil
                    reply(nil, "session unavailable")
                    return
                }
                pendingContext = nil
                contextConsumed = true
                WatchHandoffTrace.record("session_consumed", fields: ["bridge_type": "consume-session"])
                reply(context, nil)
                return
            }
            if body["op"] as? String == "ready", contextConsumed, body["mainState"] as? String == "connected" {
                DispatchQueue.main.async { self.onReady?() }
                reply(["ok": true], nil); return
            }
            if body["op"] as? String == "failed" {
                DispatchQueue.main.async { self.onFailure?() }
                reply(["ok": true], nil); return
            }
            if body["op"] as? String == "diagnostic" {
                let states = ["connected", "connecting", "disconnected", "reconnecting", "signalReconnecting", "none"]
                var fields: [String: Any] = ["bridge_type": "diagnostic"]
                if let state = body["mainState"] as? String, states.contains(state) { fields["main_room_state"] = state }
                if let state = body["shareState"] as? String, states.contains(state) { fields["share_room_state"] = state }
                if let generation = body["generation"] as? Int, generation >= 0 { fields["generation"] = generation }
                if let sid = body["trackSid"] as? String, sid.range(of: "^TR_[A-Za-z0-9]{1,80}$", options: .regularExpression) != nil { fields["track_sid"] = sid }
                if let stage = body["stage"] as? String, ["state", "share_error", "share_start", "share_stop", "share_view"].contains(stage) { fields["stage"] = stage }
                WatchHandoffTrace.record("media_state", fields: fields)
                reply(["ok": true], nil); return
            }
            if body["op"] as? String == "need-current" {
                DispatchQueue.main.async { self.onNeedCurrent?() }
                reply(["ok": true], nil)
                return
            }
            if body["op"] as? String == "focus-main" {
                DispatchQueue.main.async { self.onFocusMain?() }
                reply(["ok": true], nil)
                return
            }
            if body["op"] as? String == "receive-control",
               let payload = body["message"] as? [String: Any],
               let type = payload["t"] as? String,
               ["switch", "now", "position", "live-position"].contains(type) {
                DispatchQueue.main.async { self.onControl?(payload) }
                reply(["ok": true], nil)
                return
            }
            guard body["op"] as? String == "close" else { reply(nil, "unsupported"); return }
            DispatchQueue.main.async { self.onClose?() }
            reply(["ok": true], nil)
        }
    }
    private let bridge = Bridge()

    var onClose: (() -> Void)?
    var onNeedCurrent: (() -> Void)?
    var onFocusMain: (() -> Void)?
    var onControl: (([String: Any]) -> Void)?

    func relay(_ payload: [String: Any], reply: @escaping (Bool) -> Void) {
        guard let webView, window != nil else { reply(false); return }
        webView.callAsyncJavaScript("return await window.__meetingRelay(message)",
                                    arguments: ["message": payload], in: nil, in: .page) { result in
            switch result {
            case .success(let value): reply((value as? Bool) == true)
            case .failure: reply(false)
            }
        }
    }

    func open(url: URL, context: [String: Any]? = nil) {
        if context != nil {
            handoffReady = false
            handoffAttempt = UUID()
            let attempt = handoffAttempt
            WatchHandoffTrace.begin(context)
            DispatchQueue.main.asyncAfter(deadline: .now() + 20) { [weak self] in
                guard let self, self.handoffAttempt == attempt, !self.handoffReady, self.window != nil else { return }
                WatchHandoffTrace.record("handoff_failed", fields: ["error_stage": "ready_timeout"])
                self.close()
            }
        }
        bridge.expectedURL = url
        bridge.pendingContext = context
        bridge.contextConsumed = false
        bridge.contextDeadline = Date().addingTimeInterval(30)
        let deadline = bridge.contextDeadline
        DispatchQueue.main.asyncAfter(deadline: .now() + 30) { [weak bridge] in
            if bridge?.contextDeadline == deadline { bridge?.pendingContext = nil }
        }
        if let win = window {
            webView?.load(URLRequest(url: url))
            win.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
            return
        }
        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1280, height: 800),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false)
        // 生命周期由控制器强引用和 windowWillClose 管理，关闭时不要让 AppKit 再次释放。
        win.isReleasedWhenClosed = false
        win.title = "开台 · 一起看"
        win.minSize = NSSize(width: 960, height: 600)   // 会议窗最小可用尺寸
        win.center()
        win.setFrameAutosaveName("KaiTaiMeetingWindow")
        // 自动恢复出来的存档可能偏小（用户误拖/旧版本），保证至少默认尺寸
        if win.frame.width < 1100 || win.frame.height < 700 {
            win.setContentSize(NSSize(width: 1280, height: 800))
            win.center()
        }
        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        config.mediaTypesRequiringUserActionForPlayback = []
        bridge.onClose = { [weak self] in self?.close() }
        bridge.onNeedCurrent = { [weak self] in self?.onNeedCurrent?() }
        bridge.onFocusMain = { [weak self] in self?.onFocusMain?() }
        bridge.onControl = { [weak self] payload in self?.onControl?(payload) }
        bridge.onReady = { [weak self] in
            guard let self, !self.closeInProgress else { return }
            self.handoffReady = true
            WatchHandoffTrace.record("handoff_ready", fields: ["bridge_type": "ready", "main_room_state": "connected"])
        }
        bridge.onFailure = { [weak self] in
            guard let self else { return }
            WatchHandoffTrace.record("handoff_failed", fields: ["error_stage": self.handoffReady ? "main_disconnected" : "bootstrap"])
            self.close()
        }
        config.userContentController.addScriptMessageHandler(
            bridge, contentWorld: .page, name: Bridge.name)
        let wv = EditingWebView(frame: NSRect(x: 0, y: 0, width: 1280, height: 800), configuration: config)
        bridge.target = wv
        wv.autoresizingMask = [.width, .height]
        let md = MediaPermissionUIDelegate()
        wv.uiDelegate = md
        wv.navigationDelegate = self
        self.mediaDelegate = md
        win.contentView = wv
        win.delegate = self
        wv.load(URLRequest(url: url))
        win.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        self.window = win
        self.webView = wv
    }

    func close() {
        window?.performClose(nil)
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if allowClose { return true }
        if closeInProgress { return false }
        closeInProgress = true
        WatchHandoffTrace.record("window_closing")
        let finish: () -> Void = { [weak self, weak sender] in
            guard let self, self.closeInProgress else { return }
            self.closeInProgress = false
            self.allowClose = true
            sender?.performClose(nil)
        }
        if let view = webView {
            view.callAsyncJavaScript("return await window.__meetingCloseForHandoff()",
                                     arguments: [:], in: nil, in: .page) { _ in finish() }
            DispatchQueue.main.asyncAfter(deadline: .now() + 20) { finish() }
        } else { DispatchQueue.main.async { finish() } }
        return false
    }

    func windowWillClose(_ notification: Notification) {
        WatchHandoffTrace.record("window_closed")
        handoffAttempt = UUID()
        bridge.pendingContext = nil
        bridge.target = nil
        window?.delegate = nil
        let cb = onClose
        onClose = nil
        /* 关闭动画（_NSWindowTransformAnimation）还在运行时释放 NSWindow 会 SEGSEGV
           （2026-12-04 两份崩溃报告同源）。把 window 释放和控制器解引用推迟到下一轮
           runloop，等动画结束再动手。async 块强持有 self，控制器不会被提前回收。 */
        DispatchQueue.main.async { [self] in
            window = nil
            webView = nil
            cb?()   // 通知 AppDelegate 解引用本控制器
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard webView === self.webView else { return }
        WatchHandoffTrace.record("handoff_failed", fields: ["error_stage": "navigation"])
        close()
    }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        guard webView === self.webView else { return }
        WatchHandoffTrace.record("handoff_failed", fields: ["error_stage": "navigation"])
        close()
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard webView === self.webView else { return }
        WatchHandoffTrace.record("handoff_failed", fields: ["error_stage": "web_process"])
        close()
    }
}

final class JSBridge: NSObject, WKScriptMessageHandlerWithReply {
    static let name = "iptv"

    /// 更新源要写入的目录（app 包内只读，所以指到用户目录）
    var playlistsDir: () -> URL = { FileManager.default.temporaryDirectory }

    /// 内嵌版才有：libmpv 播放视图（精简版为 nil）
    var mpvView: (() -> NSView?)?
    /// 内嵌播放内核是否可用，决定 probe 回什么
    var embeddedAvailable = false
    /// 画中画开关（AppDelegate 注入）：面板挂载/归还播放视图
    var pipHandler: ((Bool) -> Void)?
    /// 网页里的搜索框获得/失去焦点：键盘兜底要知道此刻能不能吞按键
    var editingChanged: ((Bool) -> Void)?
    /// 网页上报的「菜单需要打勾/单选」的设置状态（主题、密度、只看收藏…）。
    /// 菜单开合是同步的，原生没法当场等网页回话，所以由网页在设置变化时主动推。
    var uiStateChanged: (([String: Any]) -> Void)?

    /// 网页顶栏可交互控件的矩形（AppKit 坐标，y 已翻转）。
    /// DragStripView.hitTest 命中即穿透给网页——顶栏按钮可点，空白处拖窗口。
    var headerRects: [(CGFloat, CGFloat, CGFloat, CGFloat)] = []

    /// 一起看会议窗口：{action:"watch-win", url/op} 由 AppDelegate 注入实现
    var watchWinHandler: (([String: Any]) -> Void)?
    var secureWatchWinHandler: ((URL, [String: Any]) -> Bool)?
    var trustedMainView: (() -> WKWebView?)?
    var meetingIsOpen: (() -> Bool)?
    var meetingIsReady: (() -> Bool)?
    var relayMeeting: (([String: Any], @escaping (Bool) -> Void) -> Void)?
    var focusMeeting: (() -> Void)?

    func userContentController(_ ucc: WKUserContentController,
                               didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        // reply 统一异步投递：在 didPostMessage 调用栈内同步调 replyHandler，
        // WebKit 偶发不把 reply 传回 JS（Promise 永挂，v1.0.2 起反复踩坑）。
        // 先退出本调用栈再回调，实测恢复可靠。
        let reply: (Any?, String?) -> Void = { payload, err in
            DispatchQueue.main.async { replyHandler(payload, err) }
        }
        guard let body = message.body as? [String: Any],
              let action = body["action"] as? String else {
            NSLog("[IPTV] bridge: bad request")
            reply(nil, "bad request")
            return
        }
        NSLog("[IPTV] bridge msg: %@", action)

        switch action {
        case "probe":            // 返回可用的外部播放器列表，前端据此决定按钮文案。
            // 只留一条有信息的日志：另外两条「开始查询 / 已回复」纯流程噪音，排查时没人看。
            let playerNames = PlayerBridge.installed().map { $0.name }
            NSLog("[IPTV] probe: players=[%@] embedded=%d",
                  playerNames.joined(separator: ","), embeddedAvailable ? 1 : 0)
            var payload: [String: Any] = ["players": playerNames]
            if embeddedAvailable { payload["embedded"] = true }
            payload["version"] = AppUpdate.currentVersion
            reply(payload, nil)

        case "mpv":
            handleMpv(body, replyHandler)

        case "editing":
            // 搜索框聚焦状态：兜底键盘监视器据此决定要不要放行按键
            let on = body["on"] as? Bool ?? false
            DispatchQueue.main.async { self.editingChanged?(on) }
            reply(["ok": true], nil)

        case "uistate":
            // 网页把当前设置推过来，原生存一份用于菜单勾选
            DispatchQueue.main.async { self.uiStateChanged?(body) }
            reply(["ok": true], nil)

        case "headerrects":
            // 顶栏控件矩形：解析后存 bridge.headerRects 供 DragStripView.hitTest 穿透判断
            var arr: [(CGFloat, CGFloat, CGFloat, CGFloat)] = []
            if let list = body["rects"] as? [[String: Any]] {
                for it in list {
                    if let x = it["x"] as? Double, let y = it["y"] as? Double,
                       let w = it["w"] as? Double, let h = it["h"] as? Double {
                        arr.append((CGFloat(x), CGFloat(y), CGFloat(w), CGFloat(h)))
                    }
                }
            }
            DispatchQueue.main.async { self.headerRects = arr }
            reply(["ok": true], nil)

        case "jslog":
            // 网页 JS 错误回传（window.onerror / unhandledrejection / setup 失败）：
            // WKWebView 里 JS 静默挂掉排查全靠统一日志；同时落盘 tick.log 便于 CLI 读取
            let msg = body["msg"] as? String ?? "?"
            NSLog("[IPTV][JS] %@", msg)
            let tickLog = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
                .appendingPathComponent("KaiTai/tick.log", isDirectory: false)
            let line = "[\(Date())] \(msg)\n"
            if let data = line.data(using: .utf8) {
                if FileManager.default.fileExists(atPath: tickLog.path) {
                    if let fh = FileHandle(forWritingAtPath: tickLog.path) { fh.seekToEndOfFile(); fh.write(data); fh.closeFile() }
                } else { try? data.write(to: tickLog) }
            }
            reply(["ok": true], nil)

        case "watch-win":
            if body["op"] as? String == "recovery" {
                guard message.frameInfo.isMainFrame, let sourceView = message.webView,
                      let expectedView = trustedMainView?(), sourceView === expectedView,
                      let outcome = body["outcome"] as? String, ["connected", "retrying", "rejoin_required"].contains(outcome) else {
                    reply(nil, "invalid window"); return
                }
                WatchHandoffTrace.record("main_recovery", fields: ["bridge_type": "recovery", "recovery_result": outcome])
                reply(["ok": true], nil); return
            }
            if body["op"] as? String == "focus-meeting" {
                guard message.frameInfo.isMainFrame, let sourceView = message.webView,
                      let expectedView = trustedMainView?(), sourceView === expectedView else {
                    reply(nil, "invalid window"); return
                }
                DispatchQueue.main.async { self.focusMeeting?() }
                reply(["ok": true], nil)
                return
            }
            if body["op"] as? String == "relay" {
                guard message.frameInfo.isMainFrame, let sourceView = message.webView,
                      let expectedView = trustedMainView?(), sourceView === expectedView,
                      let payload = body["message"] as? [String: Any],
                      let type = payload["t"] as? String,
                      ["switch", "now", "position", "live-position"].contains(type),
                      let relay = relayMeeting else { reply(nil, "invalid relay"); return }
                relay(payload) { ok in reply(["ok": ok], nil) }
                return
            }
            if body["op"] as? String == "status" {
                guard message.frameInfo.isMainFrame, let sourceView = message.webView,
                      let expectedView = trustedMainView?(), sourceView === expectedView else {
                    reply(nil, "invalid window"); return
                }
                reply(["open": meetingIsOpen?() ?? false, "ready": meetingIsReady?() ?? false], nil)
                return
            }
            if body["op"] as? String == "open-secure" {
                guard message.frameInfo.isMainFrame, let sourceView = message.webView,
                      let expectedView = trustedMainView?(), sourceView === expectedView,
                      let source = message.frameInfo.request.url,
                      let urlString = body["url"] as? String, let url = URL(string: urlString),
                      url.scheme == source.scheme, url.host == source.host, url.port == source.port,
                      url.path == "/meeting.html", url.query == nil, url.fragment == nil,
                      let context = body["context"] as? [String: Any],
                      let handler = secureWatchWinHandler else { reply(nil, "invalid session handoff"); return }
                DispatchQueue.main.async { reply(["ok": handler(url, context)], nil) }
                return
            }
            guard body["op"] as? String == "close", message.frameInfo.isMainFrame,
                  let sourceView = message.webView, let expectedView = trustedMainView?(),
                  sourceView === expectedView else { reply(nil, "unsupported"); return }
            // 只允许主窗口关闭会议窗口；打开须使用一次性内存交接。
            DispatchQueue.main.async { self.watchWinHandler?(body) }
            reply(["ok": true], nil)

        // ---- 录制任务（仅内嵌版；RecordingManager 单例内部自带并发/磁盘闸）----
        case "rec-list":
            reply(["tasks": RecordingManager.shared.list()], nil)

        case "rec-create":
            guard embeddedAvailable else { reply(nil, "录制仅内嵌版可用"); return }
            guard let url = body["url"] as? String, let channel = body["channel"] as? String else {
                reply(nil, "missing url/channel")
                return
            }
            let title = body["title"] as? String ?? channel
            let format = body["format"] as? String ?? "mp4"
            let compress = (body["compress"] as? NSNumber)?.boolValue ?? false
            let startAt = (body["startAt"] as? NSNumber)?.doubleValue
                ?? Date().timeIntervalSince1970 * 1000
            let stopAfter = (body["stopAfter"] as? NSNumber)?.doubleValue ?? 0
            let (id, err) = RecordingManager.shared.create(
                url: url, channel: channel, title: title, format: format,
                startAt: startAt, stopAfter: stopAfter, compress: compress)
            if let err { reply(nil, err) } else { reply(["id": id], nil) }

        case "rec-stop":
            guard let id = body["id"] as? String else { reply(nil, "missing id"); return }
            if let err = RecordingManager.shared.stop(id: id) { reply(nil, err) }
            else { reply(["ok": true], nil) }

        case "rec-remove":
            guard let id = body["id"] as? String else { reply(nil, "missing id"); return }
            let del = (body["deleteFile"] as? NSNumber)?.boolValue ?? false
            if let err = RecordingManager.shared.remove(id: id, deleteFile: del) { reply(nil, err) }
            else { reply(["ok": true], nil) }

        case "rec-reveal":
            guard let id = body["id"] as? String else { reply(nil, "missing id"); return }
            if let err = RecordingManager.shared.reveal(id: id) { reply(nil, err) }
            else { reply(["ok": true], nil) }

        case "rec-open":
            guard let id = body["id"] as? String else { reply(nil, "missing id"); return }
            if let err = RecordingManager.shared.open(id: id) { reply(nil, err) }
            else { reply(["ok": true], nil) }

        case "rec-folder":
            // 设置面板「打开录制文件夹」：Finder 定位到录制根目录
            if let err = RecordingManager.shared.openRoot() { reply(nil, err) }
            else { reply(["ok": true], nil) }

        case "rec-notif-status":
            // 通知授权状态：前端录制抽屉据此提示「通知被关了会收不到完成提醒」
            RecordingManager.shared.notificationStatus { s in reply(["status": s], nil) }

        case "rec-notif-test":
            // 发一条测试通知（带声音），用户可当场确认提醒链路
            RecordingManager.shared.sendTestNotification()
            reply(["ok": true], nil)

        case "rec-dir":
            // 保存位置读取/设置：body.path 为空串=恢复默认；返回当前生效目录
            if let p = body["path"] as? String {
                UserDefaults.standard.set(p.isEmpty ? nil : p, forKey: "recRootDir")
                if !p.isEmpty {
                    try? FileManager.default.createDirectory(atPath: p, withIntermediateDirectories: true)
                }
            }
            reply(["dir": RecordingManager.shared.rootDir.path,
                   "default": RecordingManager.shared.rootDir.path == RecordingManager.defaultRootDir.path], nil)

        case "rec-pickdir":
            // 系统目录选择面板（sheet 挂主窗口，不阻塞）
            guard let win = NSApp.windows.first(where: { $0.isVisible }) else {
                reply(nil, "找不到主窗口"); return
            }
            let panel = NSOpenPanel()
            panel.canChooseFiles = false
            panel.canChooseDirectories = true
            panel.allowsMultipleSelection = false
            panel.canCreateDirectories = true
            panel.message = "选择录制文件的保存目录"
            panel.beginSheetModal(for: win) { resp in
                if resp == .OK, let url = panel.url {
                    UserDefaults.standard.set(url.path, forKey: "recRootDir")
                    try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
                    reply(["dir": url.path, "default": false], nil)
                } else {
                    reply(["dir": NSNull()], nil)   // 用户取消，不当作错误
                }
            }

        // ---- AI 节目管家：原生代理 LLM 请求（绕开 CORS，OpenAI 兼容 /chat/completions）----
        case "ai":
            guard let urlStr = body["url"] as? String,
                  let apiKey = body["apiKey"] as? String,
                  let payload = body["payload"] as? [String: Any] else {
                reply(nil, "missing url/apiKey/payload")
                return
            }
            guard var comps = URLComponents(string: urlStr) else {
                reply(nil, "接口地址无效")
                return
            }
            comps.path = (comps.path as NSString).hasSuffix("/")
                ? comps.path + "chat/completions" : comps.path + "/chat/completions"
            guard let url = comps.url else { reply(nil, "接口地址无效"); return }
            var req = URLRequest(url: url, timeoutInterval: 120)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            if !apiKey.isEmpty { req.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization") }
            guard let bodyData = try? JSONSerialization.data(withJSONObject: payload) else {
                reply(nil, "payload 序列化失败")
                return
            }
            req.httpBody = bodyData
            Task {
                do {
                    let (data, resp) = try await URLSession.shared.data(for: req)
                    if let http = resp as? HTTPURLResponse, http.statusCode >= 400 {
                        let detail = String(data: data.prefix(500), encoding: .utf8) ?? ""
                        await MainActor.run {
                            reply(nil, "HTTP \(http.statusCode) \(detail)")
                        }
                        return
                    }
                    let text = String(decoding: data, as: UTF8.self)
                    await MainActor.run { reply(["text": text], nil) }
                } catch {
                    await MainActor.run { reply(nil, error.localizedDescription) }
                }
            }

        case "ai-models":
            // 拉模型列表（OpenAI 兼容 GET {base}/models），供 AI 抽屉的模型下拉
            guard let urlStr = body["url"] as? String else {
                reply(nil, "missing url"); return
            }
            let apiKey = body["apiKey"] as? String ?? ""
            guard var comps = URLComponents(string: urlStr) else {
                reply(nil, "接口地址无效"); return
            }
            comps.path = (comps.path as NSString).hasSuffix("/")
                ? comps.path + "models" : comps.path + "/models"
            guard let url = comps.url else { reply(nil, "接口地址无效"); return }
            var req = URLRequest(url: url, timeoutInterval: 20)
            if !apiKey.isEmpty { req.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization") }
            Task {
                do {
                    let (data, resp) = try await URLSession.shared.data(for: req)
                    guard let http = resp as? HTTPURLResponse else {
                        await MainActor.run { reply(nil, "响应异常") }
                        return
                    }
                    guard http.statusCode == 200 else {
                        await MainActor.run { reply(nil, "HTTP \(http.statusCode)（检查地址/Key）") }
                        return
                    }
                    var ids: [String] = []
                    if let j = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                       let arr = j["data"] as? [[String: Any]] {
                        ids = arr.compactMap { $0["id"] as? String }.sorted()
                    }
                    await MainActor.run { reply(["models": ids], nil) }
                } catch {
                    await MainActor.run { reply(nil, error.localizedDescription) }
                }
            }

        case "open":
            guard let raw = body["url"] as? String else {
                reply(nil, "missing url")
                return
            }
            if let used = PlayerBridge.open(raw) {
                NSLog("[IPTV] 已交给外部播放器: %@ ← %@", used, raw)
                reply(["player": used], nil)
            } else {
                reply(["player": NSNull()], nil)
            }

        case "download":
            guard let urls = body["urls"] as? [String], !urls.isEmpty else {
                reply(["texts": [:]], nil)
                return
            }
            Task {
                var texts: [String: String] = [:]
                var errors: [String: String] = [:]
                for u in urls {
                    do {
                        texts[u] = try await Updater.download(u)
                    } catch {
                        errors[u] = error.localizedDescription
                    }
                }
                NSLog("[IPTV] 下载列表 %d 成功 / %d 失败", texts.count, errors.count)
                await MainActor.run { reply(["texts": texts, "errors": errors], nil) }
            }

        case "save":
            guard let file = body["file"] as? String,
                  let content = body["content"] as? String else {
                reply(nil, "missing file/content")
                return
            }
            do {
                let path = try Updater.save(file: file, content: content, playlistsDir: playlistsDir())
                NSLog("[IPTV] 已写入 %@", path)
                reply(["path": path], nil)
            } catch {
                reply(nil, error.localizedDescription)
            }

        case "appupdate":
            let op = body["op"] as? String ?? "check"
            switch op {
            case "check":
                Task {
                    do {
                        if let info = try await AppUpdate.check() {
                            NSLog("[IPTV] update check: hasUpdate=%@ zip=%@", info.tag, info.zipURL)
                            await MainActor.run {
                                reply(["hasUpdate": true, "tag": info.tag,
                                              "zipURL": info.zipURL,
                                              "current": AppUpdate.currentVersion], nil)
                            }
                        } else {
                            NSLog("[IPTV] update check: no update (local=%@)", AppUpdate.currentVersion)
                            await MainActor.run {
                                reply(["hasUpdate": false,
                                              "current": AppUpdate.currentVersion], nil)
                            }
                        }
                    } catch {
                        NSLog("[IPTV] update check error: %@", error.localizedDescription)
                        await MainActor.run { reply(nil, error.localizedDescription) }
                    }
                }
            case "install":
                guard let tag = body["tag"] as? String,
                      let url = body["url"] as? String else {
                    reply(nil, "missing tag/url")
                    return
                }
                reply(["started": true], nil)
                Task {
                    try? await AppUpdate.install(AppUpdate.Info(tag: tag, zipURL: url))
                }
            default:
                reply(nil, "unknown appupdate op")
            }

        default:
            reply(nil, "unknown action")
        }
    }

    // MARK: - 内嵌播放内核的指令入口
    //
    // 网页只说三件事：播什么 / 视图放在哪 / 停。
    // 位置用 CSS 像素传进来，这里翻成 AppKit 坐标——网页的 y 向下、AppKit 的 y 向上，
    // 所以要拿容器高度减一次。
    private func handleMpv(_ body: [String: Any], _ reply: @escaping (Any?, String?) -> Void) {
        #if !EMBEDDED
        reply(["ok": false, "reason": "这是精简版，不含内嵌播放内核"], nil)
        #else
        guard let view = mpvView?() as? MpvPlayerView else {
            reply(["ok": false, "reason": "内嵌播放器未就绪"], nil)
            return
        }
        let op = body["op"] as? String ?? ""

        switch op {
        case "play":
            guard let url = body["url"] as? String, !url.isEmpty else {
                reply(nil, "missing url")
                return
            }
            DispatchQueue.main.async { view.play(url) }
            reply(["ok": true], nil)

        case "stop":
            DispatchQueue.main.async { view.stop() }
            reply(["ok": true], nil)

        case "rect":
            let x = body["x"] as? Double ?? 0
            let y = body["y"] as? Double ?? 0
            let w = body["w"] as? Double ?? 0
            let h = body["h"] as? Double ?? 0
            DispatchQueue.main.async {
                guard let host = view.superview else { return }
                let flippedY = host.isFlipped
                    ? y
                    : host.bounds.height - y - h
                view.frame = NSRect(x: x, y: flippedY, width: w, height: h)
            }
            reply(["ok": true], nil)

        case "pause":
            let paused = body["paused"] as? Bool ?? true
            DispatchQueue.main.async { view.setPaused(paused) }
            reply(["ok": true], nil)

        case "watch-position":
            guard let url = body["url"] as? String, !url.isEmpty else { reply(nil, "missing url"); return }
            DispatchQueue.main.async { reply(view.watchPosition(expectedURL: url), nil) }

        case "watch-seek":
            guard let url = body["url"] as? String, !url.isEmpty,
                  let seconds = (body["seconds"] as? NSNumber)?.doubleValue,
                  seconds.isFinite, seconds >= 0 else { reply(nil, "invalid seek"); return }
            DispatchQueue.main.async { reply(["ok": view.watchSeek(expectedURL: url, seconds: seconds)], nil) }

        case "overlay":
            // 暂停时隐藏 mpv 层，露出网页里的暂停/播放状态图标
            let hidden = body["hidden"] as? Bool ?? false
            DispatchQueue.main.async { view.isHidden = hidden }
            reply(["ok": true], nil)

        case "volume":
            let v = body["value"] as? Double ?? 100
            DispatchQueue.main.async { view.setVolume(v) }
            reply(["ok": true], nil)

        case "fullscreen":
            DispatchQueue.main.async { view.window?.toggleFullScreen(nil) }
            reply(["ok": true], nil)

        case "pip":
            // 画中画：把播放视图搬进/搬出悬浮面板（视图本身不动，mpv 渲染是 layer.contents 直更）
            let on = body["on"] as? Bool ?? false
            DispatchQueue.main.async { self.pipHandler?(on) }
            reply(["ok": true], nil)

        case "logo":
            // 播放画面右上角的频道台标（网页层看不到，得贴在 mpv 视图上）
            let url = body["url"] as? String
            DispatchQueue.main.async { view.setLogo(url) }
            reply(["ok": true], nil)

        case "setopt":
            let key = body["key"] as? String ?? ""
            let value = body["value"] as? String ?? ""
            guard !key.isEmpty, key.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "-" }) else {
                reply(nil, "bad key")
                return
            }
            DispatchQueue.main.async { view.setOption(key, value) }
            reply(["ok": true], nil)

        default:
            reply(nil, "unknown mpv op")
        }
        #endif
    }
}

// MARK: - 原生 → 网页 的事件通道

extension WKWebView {
    /// 调页面里的 window.__mpv(kind, text)。参数走 JSON 序列化，省得手工拼引号。
    func notifyMPV(_ kind: String, _ text: String) {
        let arr = (try? JSONSerialization.data(withJSONObject: [kind, text]))
            .flatMap { String(data: $0, encoding: .utf8) } ?? "[\"\",\"\"]"
        evaluateJavaScript("window.__mpv && window.__mpv.apply(null, \(arr));",
                           completionHandler: nil)
    }
}

// MARK: - 顶栏拖动条：WKWebView 吃掉所有鼠标事件，窗口拖不动；
// 在顶部放一条透明视图，把鼠标按下转成窗口拖动（避开左侧红绿灯 80px）。
// 双击 = 最大化 / 还原（系统标题栏的 zoom 行为）

final class DragStripView: NSView {
    private var lastClick = Date.distantPast
    /// 持桥引用：hitTest 要读网页上报的顶栏控件矩形（headerRects）
    weak var bridge: JSBridge?

    /// 命中网页顶栏控件（预约/录制/设置/一起看等按钮）→ 返回 nil 穿透给 WKWebView，
    /// 网页按钮才能收到点击；只有空白处才留在本视图走拖动。
    /// 否则整条顶栏（strip 覆盖 x≥80、高 52px）的点击全被拖动吃掉——2026-12-02
    /// 用户实测「预约/录制点了没反应」即此坑：拖动修好了、顶栏按钮全瞎了。
    override func hitTest(_ point: NSPoint) -> NSView? {
        for (x, y, w, h) in bridge?.headerRects ?? [] {
            if point.x >= x - 2, point.x <= x + w + 2,
               point.y >= y - 2, point.y <= y + h + 2 {
                return nil
            }
        }
        return super.hitTest(point)
    }

    override func mouseDown(with event: NSEvent) {
        let now = Date()
        if now.timeIntervalSince(lastClick) < 0.35 {
            window?.performZoom(nil)   // 双击：最大化 / 窗口化切换
        } else {
            window?.performDrag(with: event)   // 最大化时拖动也交给系统（移动窗口，不误退出最大化）
        }
        lastClick = now
    }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

/// 宿主容器：窗口缩放时把顶栏拖动条钉回顶部可视区。
/// 拖动条创建 frame 曾硬编码 840 高度（y=788），窗口被 autosave 恢复成其他高度时
/// 一出生就在可视区外——这就是「窗口拖不动」的根因（2026-12-02 实锤：探针显示
/// 条件点击全部命中 WKWebView，DragStripView 零命中）。三重兜底：
/// ① 创建时按实际 bounds 算 frame ② 本钩子随每次容器缩放重排 ③ windowDidResize。
final class HostContainerView: NSView {
    weak var strip: DragStripView?

    private func repositionStrip() {
        guard let strip else { return }
        let b = bounds
        strip.frame = NSRect(x: 80, y: b.height - 52, width: max(0, b.width - 80), height: 52)
    }

    override func resizeSubviews(withOldSize oldSize: NSSize) {
        super.resizeSubviews(withOldSize: oldSize)
        repositionStrip()
    }

    /// 创建后立即对齐一次（此时容器可能已被 autosave 恢复成任意高度）
    func alignStripNow() {
        repositionStrip()
    }
}

// MARK: - App

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate, NSWindowDelegate {
    private var window: NSWindow?
    private var server: StaticServer?
    private var webView: WKWebView?
    private var bridge: JSBridge?
    #if EMBEDDED
    private var player: MpvPlayerView?
    private var contentHost: NSView?      // 播放视图在主窗口的宿主容器（PiP 归还时要挂回去）
    private var mediaDelegate: MediaPermissionUIDelegate?   // 麦克风权限自动放行（一起看连麦）
    private var pipPanel: NSPanel?        // 画中画悬浮面板
    private var pipActive = false
    #endif
    private var dragStrip: DragStripView?  // 顶栏拖动条（窗口 resize 时手动重排，见 windowDidResize）
    private var meeting: MeetingWindowController?   // 一起看独立会议窗口（共享模式）
    /// 网页里的搜索框是否正在输入（由 JS 上报）。为 true 时键盘兜底一律放行，
    /// 否则拼音的字母键会被当成快捷键吞掉。
    private var webIsEditing = false
    private var keyMonitor: Any?
    /// 最近一次由菜单触发的动作名，只给热键自检用（区分「菜单没绑对」和「事件被抢走」）
    private var lastMenuAction = ""
    private var hotkeyTestDone = false
    /// 网页上报的设置状态（主题 / 密度 / 只看收藏 / 恢复上次频道 / 硬解），用于菜单打勾
    private var uiState: [String: Any] = [:]

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenu()
        #if EMBEDDED
        RecordingManager.shared.bootstrap()
        #endif
        // 录制/AI 功能自检（2026-12-01）：启动 6 秒后读网页绑定标记与入口可见性，
        // 8 秒时再真实调用一次 openRecDrawer/openAiDrawer 验证抽屉能打开；
        // 结果落盘 Application Support/KaiTai/selfcheck.txt（统一日志在部分环境读不到）
        func writeSelfcheck(_ tag: String, _ text: String) {
            let dir = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
                .appendingPathComponent("KaiTai", isDirectory: true)
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let line = "[\(Date())] \(tag): \(text)\n"
            if let fh = FileHandle(forWritingAtPath: dir.appendingPathComponent("selfcheck.txt").path) {
                fh.seekToEndOfFile(); fh.write(line.data(using: .utf8)!); fh.closeFile()
            } else {
                try? line.write(to: dir.appendingPathComponent("selfcheck.txt"), atomically: true, encoding: .utf8)
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
            self?.webView?.evaluateJavaScript(
                "JSON.stringify({recSupport:!!window.__recSupport," +
                "recBound:!!window.__recBound,aiBound:!!window.__aiBound," +
                "stageHidden:document.getElementById('stageTop')?.hidden," +
                "aiBtnHidden:document.getElementById('aiBtn')?.hidden," +
                "aiSectionHidden:document.getElementById('setAiSection')?.hidden})") { r, err in
                    writeSelfcheck("状态", "selfcheck=\(String(describing: r)) err=\(String(describing: err))")
                    NSLog("[IPTV] 录制/AI 自检: %@", String(describing: r))
                }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
            self?.webView?.evaluateJavaScript(
                "try{openRecDrawer();var a=document.getElementById('recScrim').hidden;" +
                "openAiDrawer();var b=document.getElementById('aiScrim').hidden;" +
                "document.getElementById('recScrim').hidden=true;" +
                "document.getElementById('aiScrim').hidden=true;" +
                "JSON.stringify({recBound:!!window.__recBound,aiBound:!!window.__aiBound," +
                "recOpened:!a,aiOpened:!b})}catch(e){JSON.stringify({err:String(e)})}") { r, err in
                    writeSelfcheck("开抽屉", "result=\(String(describing: r)) err=\(String(describing: err))")
                }
        }

        let root = Self.contentRoot()
        NSLog("[IPTV] 内容目录: %@", root.path)
        let ats = Bundle.main.object(forInfoDictionaryKey: "NSAppTransportSecurity") as? [String: Any]
        NSLog("[IPTV] Bundle=%@  ATS=%@", Bundle.main.bundlePath, ats?.description ?? "缺失")

        // 更新下来的列表写这里（app 包内是只读的）
        let writable = Self.writableRoot()
        NSLog("[IPTV] 可写目录: %@", writable.path)

        var pageURL: URL?
        do {
            let s = StaticServer(root: root, overlay: writable)
            let p = try s.start()
            self.server = s
            pageURL = URL(string: "http://127.0.0.1:\(p)/")
            NSLog("[IPTV] 本地服务已启动: %@", pageURL?.absoluteString ?? "-")
        } catch {
            NSLog("[IPTV] 本地服务启动失败: %@", error.localizedDescription)
        }

        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1280, height: 840),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered,
            defer: false
        )
        // 标题栏融入界面：内容延伸到标题栏下、透明标题栏、隐藏标题文字，
        // 红绿灯直接悬浮在网页顶栏上（顶栏给左侧留出 80px）
        win.styleMask.insert(.fullSizeContentView)
        win.titlebarAppearsTransparent = true
        win.titleVisibility = .hidden
        win.isMovableByWindowBackground = true
        win.title = "开台直播"
        win.minSize = NSSize(width: 900, height: 600)
        // 关掉系统的「窗口状态恢复」：它会连全屏状态一起恢复，导致启动直接进全屏、
        // 或把窗口放回已拔掉的外接屏坐标。位置记忆交给下面的 frameAutosaveName。
        win.isRestorable = false
        // 窗口尺寸/位置记忆：有存档就恢复，没有才居中。
        // 必须先 setFrameUsingName 再 setFrameAutosaveName，否则首次运行会把居中后的
        // 默认 frame 当成用户偏好写进去，之后再也回不到「自动居中」。
        var frameRestored = win.setFrameUsingName("KaiTaiMainWindow")
        if frameRestored {
            // 存档可能来自已断开的外接屏：与任一屏幕的可见区都不相交就当作没恢复
            frameRestored = NSScreen.screens.contains { $0.visibleFrame.intersects(win.frame) }
        }
        if !frameRestored {
            win.center()
        }
        win.setFrameAutosaveName("KaiTaiMainWindow")

        let config = WKWebViewConfiguration()
        config.preferences.setValue(true, forKey: "developerExtrasEnabled")
        // 一起看连麦：远端音轨是 SDK 自动挂的 <audio autoplay>，默认策略下可能被判
        // 「有声自动播放」拦截——mic 开着却两边都没声。本地可信页面直接放开。
        config.mediaTypesRequiringUserActionForPlayback = []
        // 注入 JS 桥：前端可用 window.webkit.messageHandlers.iptv 调外部播放器 / 更新源
        self.bridge = JSBridge()
        if let bridge {
            bridge.playlistsDir = { Self.writableRoot().appendingPathComponent("playlists", isDirectory: true) }
            bridge.editingChanged = { [weak self] on in self?.webIsEditing = on }
            bridge.watchWinHandler = { [weak self] body in self?.handleWatchWin(body) }
            bridge.trustedMainView = { [weak self] in self?.webView }
            bridge.meetingIsOpen = { [weak self] in self?.meeting != nil }
            bridge.meetingIsReady = { [weak self] in self?.meeting?.isHandoffReady ?? false }
            bridge.focusMeeting = { [weak self] in self?.meeting?.window?.makeKeyAndOrderFront(nil) }
            bridge.relayMeeting = { [weak self] payload, reply in
                guard let meeting = self?.meeting else { reply(false); return }
                meeting.relay(payload, reply: reply)
            }
            bridge.secureWatchWinHandler = { [weak self] url, context in
                guard let self, self.meeting == nil else { return false }
                let m = MeetingWindowController()
                m.onClose = { [weak self] in self?.meeting = nil }
                m.onNeedCurrent = { [weak self] in
                    self?.webView?.evaluateJavaScript("if (state.current) { watchBroadcastSwitch(state.current.name); watchBroadcastPosition(); }")
                }
                m.onFocusMain = { [weak self] in self?.webView?.window?.makeKeyAndOrderFront(nil) }
                m.onControl = { [weak self] payload in
                    self?.webView?.callAsyncJavaScript("return window.__watchMeetingControl(message)",
                        arguments: ["message": payload], in: nil, in: .page) { _ in }
                }
                self.meeting = m
                m.open(url: url, context: context)
                return true
            }
            bridge.uiStateChanged = { [weak self] st in
                guard let self else { return }
                self.uiState = st
                self.refreshMenuStates()
            }
            config.userContentController.addScriptMessageHandler(
                bridge, contentWorld: .page, name: JSBridge.name)
        }
        // 注入当前版本号：设置-关于的「版本详情」启动即显示，不用等检查更新。
        // __yspRelay 告诉前端「本进程内置了央视频中继」，清单里的央视频地址才敢改走本地
        let ver = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
        if ProcessInfo.processInfo.environment["KAITAI_NO_USERSCRIPT"] == nil {
            let verScript = WKUserScript(
                source: "window.__appVersion = '\(ver)'; window.__yspRelay = true;"
                    + " window.__recSupport = true; window.__aiSupport = true;",
                injectionTime: .atDocumentStart, forMainFrameOnly: true)
            config.userContentController.addUserScript(verScript)
        }

        let wv = EditingWebView(frame: NSRect(x: 0, y: 0, width: 1280, height: 840), configuration: config)
        wv.autoresizingMask = [.width, .height]
        wv.allowsBackForwardNavigationGestures = false
        // 挂 UIDelegate：getUserMedia（一起看麦克风）的授权回调走这里，必须持有强引用
        let mediaDelegate = MediaPermissionUIDelegate()
        wv.uiDelegate = mediaDelegate
        self.mediaDelegate = mediaDelegate

        if let pageURL {
            wv.load(URLRequest(url: pageURL))
        } else {
            wv.loadHTMLString(
                "<meta charset='utf-8'><body style='font:14px -apple-system;padding:40px'>"
                + "本地服务启动失败，请检查 127.0.0.1 是否被占用。</body>", baseURL: nil)
        }

        // 网页和播放视图放同一个容器里：播放视图叠在网页上方，位置由网页报上来的
        // #screen 矩形决定。容器本身不设 wantsLayer，避免把整条层级带成 layer-backed。
        let container = HostContainerView(frame: NSRect(x: 0, y: 0, width: 1280, height: 840))
        container.autoresizingMask = [.width, .height]
        container.addSubview(wv)
        self.contentHost = container

        #if EMBEDDED
        let player = MpvPlayerView(frame: NSRect(x: 0, y: 0, width: 960, height: 540))
        player.isHidden = true
        container.addSubview(player, positioned: .above, relativeTo: wv)
        self.player = player
        if let bridge {
            bridge.mpvView = { [weak player] in player }
            bridge.embeddedAvailable = true
            bridge.pipHandler = { [weak self] on in self?.setPip(on) }
        }
        player.onFirstFrame = { [weak player, weak wv] in
            player?.isHidden = false
            wv?.notifyMPV("firstframe", "")
        }
        player.onFailed = { [weak player, weak wv] msg in
            player?.isHidden = true
            wv?.notifyMPV("fail", msg)
        }
        player.onEnded = { [weak player, weak wv] in
            player?.isHidden = true
            wv?.notifyMPV("ended", "")
        }

        // 自检：IPTV_PLAY_URL=<直链> 时直接起播并播报结果，用来验证「内核接得通」
        if let u = ProcessInfo.processInfo.environment["IPTV_PLAY_URL"], !u.isEmpty {
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                NSLog("[IPTV] 自检播放: %@", u)
                player.isHidden = false
                player.play(u)
            }
            // 时长可调：默认 18 秒够看「通不通」，验证长播稳定性用 IPTV_PLAY_SECS
            let secs = Double(ProcessInfo.processInfo.environment["IPTV_PLAY_SECS"] ?? "") ?? 18
            DispatchQueue.main.asyncAfter(deadline: .now() + secs) {
                NSLog("[IPTV] 自检结束，退出")
                NSApp.terminate(nil)
            }
        }
        #endif

        win.contentView = container

        // 顶栏拖动条：盖在所有视图最上层（含 mpv 层），只占顶部 52px 且避开红绿灯
        let dragStrip = DragStripView(frame: NSRect(x: 80, y: 840 - 52, width: 1280 - 80, height: 52))
        dragStrip.autoresizingMask = [.width, .minYMargin]
        container.addSubview(dragStrip, positioned: .above, relativeTo: nil)
        self.dragStrip = dragStrip
        container.strip = dragStrip
        dragStrip.bridge = bridge
        container.alignStripNow()   // 创建即按实际容器高度对齐（autosave 可能已恢复成非 840 高度）

        win.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        // 键盘焦点直接交给网页（2026-11-30 修）：窗口刚起来时 firstResponder 是窗口自己，
        // 键盘事件不会进 WKWebView —— 表现为「刚启动时按空格 / ↑↓ / 数字键全都没反应，
        // 必须先拿鼠标点一下页面才行」。网页里的 keydown 是快捷键的唯一入口，所以这里显式接管。
        // 播放时盖在上面的 mpv 视图不接受 firstResponder，不会把焦点抢回去。
        win.delegate = self
        DispatchQueue.main.async {
            win.makeFirstResponder(wv)
        }

        self.window = win
        self.webView = wv
        installKeyFallback()

        // 诊断：定时轮询网页里的 window.__diag，观察 JS 侧桥挂点
        if ProcessInfo.processInfo.environment["IPTV_DIAG"] != nil {
            for delay in [5.0, 12.0, 25.0] {
                DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
                    self.webView?.evaluateJavaScript("String(window.__diag || '(undefined)')") { r, e in
                        NSLog("[IPTV] diag@%ds: %@ err=%@", Int(delay), r as? String ?? "nil", e?.localizedDescription ?? "-")
                    }
                }
            }
        }

        // 自检：设置 IPTV_SELFTEST=1 时 8 秒后自动关窗，
        // 用于验证「关窗 → 进程退出 → 端口释放」这条链路。
        if ProcessInfo.processInfo.environment["IPTV_SELFTEST"] != nil {
            DispatchQueue.main.asyncAfter(deadline: .now() + 8) {
                NSLog("[IPTV] 自检：关闭窗口")
                win.close()
            }
        }

        // 自检：IPTV_BRIDGE_TEST=1 探测 JS 桥；IPTV_BRIDGE_URL=... 真的调外部播放器；
        // IPTV_EVAL="<js>" 直接跑一段自定义 JS（用来点真实按钮，验证接线）
        if ProcessInfo.processInfo.environment["IPTV_BRIDGE_TEST"] != nil {
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) {
                let openURL = ProcessInfo.processInfo.environment["IPTV_BRIDGE_URL"] ?? ""
                let custom = ProcessInfo.processInfo.environment["IPTV_EVAL"] ?? ""
                let js: String
                if !custom.isEmpty {
                    js = custom
                } else if openURL.isEmpty {
                    js = "return await window.webkit.messageHandlers.iptv.postMessage({action:'probe'});"
                } else {
                    js = "return await window.webkit.messageHandlers.iptv.postMessage({action:'open', url: U});"
                }
                wv.callAsyncJavaScript(js, arguments: ["U": openURL], in: nil, in: .page) { result in
                    switch result {
                    case .success(let v):
                        // 压成单行 JSON，否则 NSLog 会把多行字典截断
                        var s = String(describing: v)
                        if JSONSerialization.isValidJSONObject(v),
                           let d = try? JSONSerialization.data(withJSONObject: v),
                           let j = String(data: d, encoding: .utf8) {
                            s = j
                        }
                        NSLog("[IPTV] 桥自检结果: %@", s)
                    case .failure(let e):
                        NSLog("[IPTV] 桥自检失败: %@", e.localizedDescription)
                    }
                    // 点按钮这类动作是异步的，留 3 秒再退，别把链路掐断
                    DispatchQueue.main.asyncAfter(deadline: .now() + 3.0) { NSApp.terminate(nil) }
                }
            }
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    /// 一起看会议窗口：网页 {action:"watch-win", op/url} 的落点
    func handleWatchWin(_ body: [String: Any]) {
        let op = body["op"] as? String ?? "open"
        if op == "close" {
            meeting?.close()
            return
        }
        guard let urlStr = body["url"] as? String, let url = URL(string: urlStr) else { return }
        if meeting == nil {
            let m = MeetingWindowController()
            m.onClose = { [weak self] in self?.meeting = nil }
            meeting = m
        }
        meeting?.open(url: url)
    }

    func windowDidResize(_ notification: Notification) {
        // 顶栏拖动条跟随窗口。autoresizingMask([.width, .minYMargin]) 实测不生效
        // （2026-12-02 拖动失灵根因：窗口从 840 缩到 755 后拖动条还停在 y=788，
        // 飘出可视区上方，点击永远命中 WKWebView）。这里手动重排兜死。
        guard let strip = dragStrip, let host = strip.superview else { return }
        let b = host.bounds
        strip.frame = NSRect(x: 80, y: b.height - 52, width: max(0, b.width - 80), height: 52)
    }

    // MARK: - 画中画（2026-12-02）
    //
    // 把 MpvPlayerView 从主窗口容器搬进悬浮 NSPanel，播什么由网页继续管（切台/暂停/音量
    // 走原有桥）。mpv 渲染是 layer.contents 直更，不绑定窗口，跨窗口搬移不需要重建内核。
    // ⌃⌘P（菜单「播放 → 画中画」）进出；面板顶部条可拖动，双击返回主窗口。
    #if EMBEDDED
    private static let pipSize = NSSize(width: 426, height: 262)   // 16:9 画面 + 22px 拖动条

    func setPip(_ on: Bool) {
        guard let player = self.player else { return }
        if on == pipActive { return }
        pipActive = on
        if on {
            let panel = NSPanel(contentRect: NSRect(origin: .zero, size: Self.pipSize),
                                styleMask: [.borderless, .nonactivatingPanel],
                                backing: .buffered, defer: false)
            panel.title = "画中画"
            panel.isOpaque = true
            panel.backgroundColor = .black
            panel.level = .floating
            panel.hasShadow = true
            panel.isReleasedWhenClosed = false
            panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]  // 主窗口全屏时也能浮

            let bar = PipBarView(frame: NSRect(x: 0, y: Self.pipSize.height - 22,
                                               width: Self.pipSize.width, height: 22))
            bar.onReturn = { [weak self] in self?.setPip(false) }
            panel.contentView?.addSubview(bar)
            player.removeFromSuperview()
            player.frame = NSRect(x: 0, y: 0,
                                  width: Self.pipSize.width, height: Self.pipSize.height - 22)
            panel.contentView?.addSubview(player)

            // 挂在主窗口所在屏幕的右下角（visibleFrame 已排除 Dock 与菜单栏）
            let screen = window?.screen ?? NSScreen.main
            let vf = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
            panel.setFrameOrigin(NSPoint(x: vf.maxX - Self.pipSize.width - 16, y: vf.minY + 10))
            panel.orderFront(nil)
            pipPanel = panel
        } else {
            guard let host = contentHost else { return }
            player.removeFromSuperview()
            player.frame = NSRect(x: 0, y: 0, width: 960, height: 540)  // 占位，网页马上重发 rect
            host.addSubview(player, positioned: .above, relativeTo: host.subviews.first)
            pipPanel?.orderOut(nil)
            pipPanel = nil
        }
    }
    #endif

    /// 设置项接进菜单的自检：点菜单里的「深色」「只看收藏」，网页状态必须真的变。
    private func runMenuCfgTest() {
        let main = NSApp.mainMenu
        func menu(_ t: String) -> NSMenu? {
            main?.items.compactMap { $0.submenu }.first { $0.title == t }
        }
        /// 支持两级：传入 ["显示","主题","深色"]
        func item(_ path: [String]) -> NSMenuItem? {
            guard var m = menu(path[0]) else { return nil }
            for (i, name) in path.dropFirst().enumerated() {
                guard let it = m.items.first(where: { $0.title == name }) else { return nil }
                if i == path.count - 2 { return it }
                guard let s = it.submenu else { return nil }
                m = s
            }
            return nil
        }
        func fire(_ path: [String], _ next: @escaping () -> Void) {
            guard let it = item(path), let a = it.action else {
                NSLog("[IPTV] 配置自检: 找不到 %@", path.joined(separator: " → ")); next(); return
            }
            let ok = NSApp.sendAction(a, to: it.target, from: it)
            NSLog("[IPTV] 配置自检: 点「%@」= %@", path.joined(separator: " → "), ok ? "true" : "false")
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { next() }
        }
        func snap(_ tag: String, _ done: @escaping () -> Void) {
            webView?.evaluateJavaScript(
                "JSON.stringify({theme:settings.theme,data:document.documentElement.dataset.theme," +
                "density:settings.density,favOnly:!!settings.favOnly," +
                "compact:document.body.classList.contains('compact')})") { r, _ in
                NSLog("[IPTV] 配置自检[%@]: %@", tag, String(describing: r))
                done()
            }
        }
        // 顺便验「最近观看」：点分类行，看列表真渲染出多少条（历史 13 条应该出 13 行）
        func checkHistory(_ done: @escaping () -> Void) {
            webView?.evaluateJavaScript(
                "(function(){var b=[].slice.call(document.querySelectorAll('#groups .gitem'))" +
                ".filter(function(x){return x.textContent.indexOf('最近观看')>=0})[0];" +
                "if(!b) return 'no-row'; b.click();" +
                "return JSON.stringify({rows:document.querySelectorAll('#list .chan').length," +
                "hist:state.history.length,active:state.activeCat});})()") { r, _ in
                NSLog("[IPTV] 配置自检[最近观看]: %@", String(describing: r))
                done()
            }
        }

        snap("初始") {
            fire(["显示", "主题", "深色"]) {
                snap("切深色后") {
                    fire(["频道", "只看收藏"]) {
                        snap("只看收藏后") {
                            checkHistory {
                                fire(["显示", "主题", "跟随系统"]) {
                                    snap("恢复跟随系统") {
                                        NSLog("[IPTV] 配置自检结束，退出")
                                        NSApp.terminate(nil)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    /// 菜单动作端到端自检：完全按「鼠标点菜单项」的路径（sendAction → menuAction →
    /// evaluateJavaScript → window.__kaitaiMenu）跑一遍，每步前后读网页状态。
    /// 判定标准是**网页状态真的变了**，不是 sendAction 返回 true ——
    /// 之前就是 sendAction 全 true、菜单却毫无反应，藏了很久。
    private func runMenuActTest() {
        let menus: [NSMenu] = NSApp.mainMenu?.items.compactMap { $0.submenu } ?? []
        func find(_ t: String) -> NSMenuItem? {
            for m in menus { if let it = m.items.first(where: { $0.title == t }) { return it } }
            return nil
        }
        func snap(_ tag: String, _ done: @escaping () -> Void) {
            webView?.evaluateJavaScript(
                "JSON.stringify({vol:document.getElementById('vol').value," +
                "q:document.activeElement&&document.activeElement.id," +
                "toast:(document.getElementById('toast')||{}).textContent||''," +
                "scrim:(document.getElementById('settingsScrim')||{}).hidden})") { r, _ in
                NSLog("[IPTV] 动作自检[%@] 状态: %@", tag, String(describing: r))
                done()
            }
        }
        func js(_ code: String, _ done: @escaping () -> Void) {
            webView?.evaluateJavaScript(code) { r, e in
                if let e { NSLog("[IPTV] 动作自检 JS 失败: %@", e.localizedDescription) }
                else { NSLog("[IPTV] 动作自检 JS 返回: %@", String(describing: r)) }
                done()
            }
        }
        func fire(_ title: String, _ next: @escaping () -> Void) {
            guard let it = find(title), let act = it.action else {
                NSLog("[IPTV] 动作自检: 找不到 %@", title); next(); return
            }
            let ok = NSApp.sendAction(act, to: it.target, from: it)
            NSLog("[IPTV] 动作自检: sendAction(%@) = %@", title, ok ? "true" : "false")
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { next() }
        }

        // 先把音量压到 40，否则「音量 +」在 100 封顶看不出任何变化（上一轮就是这么误判的）
        js("applyVolume(40, true);") {
            snap("初始(vol 应为 40)") {
                fire("音量 +") {
                    snap("音量+ 之后(应 45)") {
                        fire("收藏 / 取消收藏当前频道") {
                            snap("收藏之后(toast 要有字)") {
                                fire("设置…") {
                                    snap("设置之后(scrim 应为 false)") {
                                        NSLog("[IPTV] 动作自检结束，退出")
                                        NSApp.terminate(nil)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // 自检：IPTV_MENU_TEST=1 时 3 秒后逐个检查菜单接线并触发「设置…」，
    // 验证 target/action → menuAction → evaluateJavaScript 这条链路
    func applicationDidBecomeActive(_ notification: Notification) {
        // 自检：IPTV_MENU_ACT=1 直接按「点击菜单」的同等路径（sendAction）逐项触发，
        // 每一步读一次网页状态，判断「点了没反应」到底是菜单没派发还是网页没生效
        if ProcessInfo.processInfo.environment["IPTV_MENU_ACT"] != nil,
           ProcessInfo.processInfo.environment["IPTV_MENU_ACT_TAG"] == nil {
            setenv("IPTV_MENU_ACT_TAG", "1", 1)
            DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
                self?.runMenuActTest()
            }
            return
        }
        // 自检：IPTV_MENU_OPEN=播放 真的把某个一级菜单弹出来，配合外部截图看
        // 「菜单项是不是灰的」—— 读 isEnabled 不可靠（缓存值），只能看画面
        if let title = ProcessInfo.processInfo.environment["IPTV_MENU_OPEN"],
           ProcessInfo.processInfo.environment["IPTV_MENU_OPEN_TAG"] == nil {
            setenv("IPTV_MENU_OPEN_TAG", "1", 1)
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in
                guard let self, let win = self.window, let menu = NSApp.mainMenu else { return }
                guard let m = menu.items.compactMap({ $0.submenu }).first(where: { $0.title == title })
                else { NSLog("[IPTV] 找不到菜单 %@", title); return }
                NSLog("[IPTV] 弹出菜单: %@", title)
                m.popUp(positioning: nil, at: NSPoint(x: 180, y: win.frame.height - 120),
                       in: win.contentView!)
                NSLog("[IPTV] 菜单已收起")
                DispatchQueue.main.asyncAfter(deadline: .now() + 1) { NSApp.terminate(nil) }
            }
            return
        }
        // 自检：IPTV_MENU_CFG=1 验证「设置项接进菜单」这条线：
        // 点菜单改主题/只看收藏 → 网页状态要真的变 → 再点回来
        if ProcessInfo.processInfo.environment["IPTV_MENU_CFG"] != nil,
           ProcessInfo.processInfo.environment["IPTV_MENU_CFG_TAG"] == nil {
            setenv("IPTV_MENU_CFG_TAG", "1", 1)
            DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in
                self?.runMenuCfgTest()
            }
            return
        }
        if ProcessInfo.processInfo.environment["IPTV_THEME_TEST"] != nil,
           ProcessInfo.processInfo.environment["IPTV_THEME_TAG"] == nil {
            setenv("IPTV_THEME_TAG", "1", 1)
            // 先切到「跟随系统」，之后每秒报一次：网页看到的系统深浅 + 实际主题
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
                self?.webView?.evaluateJavaScript(
                    "(function(){var b=document.querySelector('#setTheme button[data-v=system]');" +
                    "if(b)b.click();return 'clicked';})()") { r, _ in
                    NSLog("[IPTV] 主题自检: 点击跟随系统 = %@", String(describing: r))
                }
                for i in 1...14 {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.8 * Double(i)) {
                        self?.webView?.evaluateJavaScript(
                            "JSON.stringify({dark:window.matchMedia('(prefers-color-scheme: dark)').matches," +
                            "data:document.documentElement.dataset.theme,theme:settings.theme})") { r, _ in
                            NSLog("[IPTV] 主题自检 %@s: %@", String(i), String(describing: r))
                        }
                    }
                }
                DispatchQueue.main.asyncAfter(deadline: .now() + 13) { NSApp.terminate(nil) }
            }
            return
        }
        if ProcessInfo.processInfo.environment["IPTV_HOTKEY_TEST"] != nil && !hotkeyTestDone {
            hotkeyTestDone = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in
                self?.runHotkeyTest()
            }
            return
        }
        guard ProcessInfo.processInfo.environment["IPTV_MENU_TEST"] != nil else { return }
        // 7 秒：等 AppKit 把系统项注入完、几轮 strip 也跑完，再打印才有意义
        DispatchQueue.main.asyncAfter(deadline: .now() + 7) { [weak self] in
            guard let main = NSApp.mainMenu else {
                NSLog("[IPTV] 菜单自检失败: mainMenu 为空")
                return
            }
            for item in main.items {
                guard let sub = item.submenu else { continue }
                // 关键：先 update() 走一遍真正的启用校验（菜单要显示时系统就是这么做的），
                // 否则读到的 isEnabled 是旧的缓存值 —— 之前自检全绿、界面上却整片灰的就是这个坑
                sub.update()
                for it in sub.items {
                    NSLog("[IPTV] 菜单自检: [%@] %@ | target=%@ enabled=%@ key='%@' mask=%lu act=%@ state=%ld",
                          item.title, it.title,
                          it.target.map { String(describing: type(of: $0)) } ?? "nil",
                          it.isEnabled ? "yes" : "no",
                          it.keyEquivalent, it.keyEquivalentModifierMask.rawValue,
                          it.action.map(NSStringFromSelector) ?? "nil", it.state.rawValue)
                    // 二级菜单（画质增强、睡眠定时）也要列出来，否则自检看不到它们
                    if let deep = it.submenu {
                        for d in deep.items {
                            NSLog("[IPTV] 菜单自检:   [%@ → %@] %@ enabled=%@ state=%ld act=%@",
                                  item.title, it.title, d.title, d.isEnabled ? "yes" : "no",
                                  d.state.rawValue, d.action.map(NSStringFromSelector) ?? "nil")
                        }
                    }
                    if it.title.contains("设置"), let act = it.action {
                        let ok = NSApp.sendAction(act, to: it.target, from: it)
                        NSLog("[IPTV] 菜单自检: sendAction(设置…) = %@", ok ? "true" : "false")
                    }
                }
            }
            // 先探一下 JS 环境状态，再看动作效果
            self?.webView?.evaluateJavaScript(
                "(function(){" +
                "var out={};out.menu=typeof window.__kaitaiMenu;" +
                "var btn=document.getElementById('settingsBtn');out.btn=!!btn;" +
                "btn.click();" +
                "out.scrimAfterClick=document.getElementById('settingsScrim').hidden;" +
                "out.listener=typeof window.__bindDone;" +
                "return JSON.stringify(out);})()",
                completionHandler: { r, _ in
                    NSLog("[IPTV] 菜单自检: JS分解测试 = %@", String(describing: r))
                })
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                self?.webView?.evaluateJavaScript(
                    "document.getElementById('settingsScrim').hidden",
                    completionHandler: { r, _ in
                        NSLog("[IPTV] 菜单自检: settingsScrim.hidden = %@", String(describing: r))
                        NSApp.terminate(nil)
                    })
            }
        }
    }

    /// 热键自检（2026-11-30）：用户在界面上反馈「含 ⌘ 的菜单快捷键不生效」。
    /// 用 NSApp.postEvent 把合成的 ⌘ 事件塞进真实事件队列 —— 这样会依次经过
    /// 本地监视器（installKeyFallback）→ 菜单 performKeyEquivalent → 响应链，
    /// 和真人按键的路径基本一致（而且不需要辅助功能权限）。
    /// 判定方式：看日志里 「快捷键拦截: <动作>」 是否按投递顺序一条条出现。
    private func runHotkeyTest() {
        // (字符, shift, control, keyCode, 期望动作)
        let cases: [(String, Bool, Bool, UInt16, String)] = [
            ("p", false, false, 35, "pause"),
            ("R", true, false, 15, "retry"),
            ("D", true, false, 2, "fav"),
            ("=", false, false, 24, "volup"),
            ("-", false, false, 27, "voldown"),
            ("C", true, false, 8, "copy"),
            ("O", true, false, 31, "openbrowser"),
            ("F", false, false, 3, "search"),
            ("U", false, false, 32, "checkupd"),
            ("U", true, false, 32, "update"),
            (",", false, false, 43, "settings"),
            ("f", false, true, 3, "fullscreen"),
        ]
        NSLog("[IPTV] 热键自检开始（窗口 #%ld, key=%@）",
              window?.windowNumber ?? -1, window?.isKeyWindow == true ? "yes" : "no")
        for (i, c) in cases.enumerated() {
            let (ch, shift, ctl, code, expect) = c
            var mods: NSEvent.ModifierFlags = [.command]
            if shift { mods.insert(.shift) }
            if ctl { mods.insert(.control) }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.4 * Double(i + 1)) { [weak self] in
                guard let self, let win = self.window else { return }
                // 真机按键的 charactersIgnoringModifiers 带 Shift 的大写形态
                guard let ev = NSEvent.keyEvent(
                    with: .keyDown, location: .zero, modifierFlags: mods,
                    timestamp: ProcessInfo.processInfo.systemUptime,
                    windowNumber: win.windowNumber, context: nil,
                    characters: ch, charactersIgnoringModifiers: ch,
                    isARepeat: false, keyCode: code) else { return }
                self.lastMenuAction = ""
                NSApp.postEvent(ev, atStart: false)
                NSLog("[IPTV] 热键自检 投递 %@ key=%u mask=%lu 期望动作=%@",
                      ch, code, mods.rawValue, expect)
            }
        }
        let wait = 0.4 * Double(cases.count) + 2.0
        DispatchQueue.main.asyncAfter(deadline: .now() + wait) { [weak self] in
            // 收尾：确认网页侧还活着、⌘F 之后焦点确实落在搜索框
            // toast 有字说明 ⇧⌘D 真的执行到了 favCurrent（不是「派发了但网页没反应」）
            self?.webView?.evaluateJavaScript(
                "JSON.stringify({act:document.activeElement&&document.activeElement.id," +
                "toast:(document.getElementById('toast')||{}).textContent||''," +
                "menu:typeof window.__kaitaiMenu,key:typeof window.__kaitaiKey})") { r, _ in
                NSLog("[IPTV] 热键自检 收尾: %@", String(describing: r))
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
                    NSLog("[IPTV] 热键自检结束，退出")
                    NSApp.terminate(nil)
                }
            }
        }
    }

    /// 从别的 App 切回来时，焦点可能停在窗口本身而不是网页上，
    /// 这时快捷键会整体失灵。只在「firstResponder 就是窗口」时纠正，
    /// 网页内部（搜索框等）已有的焦点一律不动。
    func windowDidBecomeKey(_ notification: Notification) {
        guard let w = notification.object as? NSWindow,
              let wv = webView, w.firstResponder === w else { return }
        w.makeFirstResponder(wv)
    }

    /// 键盘兜底（2026-11-30）：输入法激活时 WebKit 可能整段吞掉按键 ——
    /// 要么 e.key 变成 "Process"，要么连 keydown 都不发。用户看到的就是
    /// 「一个快捷键都不灵」。这里在 App 层拦一道：只认快捷键用得到的固定键位，
    /// 命中就转给网页的 window.__kaitaiKey，其余按键一律原样放行（不影响打字和输入法）。
    /// 因为命中的键在这里被吞掉，网页侧不会再收到一次，所以不存在双触发。
    private func installKeyFallback() {
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] ev in
            guard let self, let win = self.window, ev.window === win else { return ev }

            // ① ⌘ 系列（2026-11-30 晚追加）：不再依赖菜单 keyEquivalent。
            //    实测 mainMenu.performKeyEquivalent 对「⇧⌘D」只有在字符传小写时才命中，
            //    而真机按键的 charactersIgnoringModifiers 是大写 "D" —— 也就是带 Shift 的
            //    组合键在真机上永远匹配不上。再加上中文输入法可能整体吞键、WKWebView 会抢
            //    ⌘F/⌘= 这类，菜单那条路太不可控。这里统一在进程内拦截：
            //    精确匹配 keyCode + 修饰键 → 直接走网页已有的 window.__kaitaiMenu。
            if ev.modifierFlags.contains(.command) {
                guard let act = Self.cmdShortcut(for: ev) else { return ev }
                self.runShortcutAction(act)
                return nil
            }

            // ② 裸键（空格 / 方向键 / 数字 / f m r e）。
            //    搜索框在输入时必须全部放行，否则拼音的字母键会被当快捷键吞掉。
            guard !self.webIsEditing else { return ev }
            guard let key = Self.shortcutKey(for: ev.keyCode) else { return ev }
            self.webView?.evaluateJavaScript(
                "window.__kaitaiKey && window.__kaitaiKey('\(key)');", completionHandler: nil)
            return nil
        }
    }

    /// ⌘ 组合键 → 动作名。只认精确的修饰键组合，其余（⌘Q / ⌘H / ⌘C / ⌘V / ⌘A …）一律放行，
    /// 免得把系统与输入框行为一起改坏。
    ///
    /// ⚠️ 这张表是「真机上唯一生效的 ⌘ 快捷键来源」：菜单里的 keyEquivalent 只负责在菜单上
    /// 显示提示，实际按键走这里（原因见 installKeyFallback 的注释）。加键时三处要一起改：
    /// ① 这张表 ② buildMenu 里对应的 menuItem(key:) ③ web/index.html 的快捷键说明。
    private static func cmdShortcut(for ev: NSEvent) -> String? {
        let m = ev.modifierFlags.intersection([.command, .shift, .option, .control])
        guard m.contains(.command), !m.contains(.option) else { return nil }
        let shift = m.contains(.shift)
        if m.contains(.control) {
            // ⌃⌘F 全屏
            return (ev.keyCode == 3 && !shift) ? "fullscreen" : nil
        }
        switch (ev.keyCode, shift) {
        case (35, false): return "pause"        // ⌘P
        case (35, true): return "pip"           // ⇧⌘P 画中画
        case (15, false): return "reload"       // ⌘R
        case (15, true): return "retry"         // ⇧⌘R
        case (2, true): return "fav"            // ⇧⌘D
        case (24, false): return "volup"        // ⌘=
        case (27, false): return "voldown"      // ⌘-
        case (8, true): return "copy"           // ⇧⌘C
        case (3, false): return "search"        // ⌘F
        case (32, false): return "checkupd"     // ⌘U
        case (32, true): return "update"        // ⇧⌘U
        case (43, false): return "settings"     // ⌘,
        case (31, true): return "openbrowser"   // ⇧⌘O
        case (17, true): return "rec"           // ⇧⌘T 录制任务
        case (0, true): return "ai"             // ⇧⌘A AI 节目管家
        case (11, true): return "book"          // ⇧⌘B 预约节目
        case (13, true): return "watch"         // ⇧⌘W 一起看
        case (7, true): return "epggrid"        // ⇧⌘G 节目指南（多频道时间轴）
        default: return nil
        }
    }

    /// 执行一个动作名：大部分直接转给网页的 __kaitaiMenu（和菜单点选走同一套实现），
    /// 少数必须原生做的（全屏 / 重新载入 / 交给浏览器）在这里分流。
    private func runShortcutAction(_ act: String) {
        NSLog("[IPTV] 快捷键拦截: %@", act)
        switch act {
        case "fullscreen":
            window?.toggleFullScreen(nil)
        case "reload":
            webView?.reload()
        case "openbrowser":
            openCurrentURLInBrowser(NSMenuItem())
        default:
            webView?.evaluateJavaScript(menuCall(act), completionHandler: nil)
        }
    }

    /// keyCode → 网页约定的键名。只列快捷键用得到的键，其余返回 nil 表示放行。
    private static func shortcutKey(for code: UInt16) -> String? {
        switch code {
        case 49: return " "
        case 53: return "Escape"
        case 123: return "ArrowLeft"
        case 124: return "ArrowRight"
        case 125: return "ArrowDown"
        case 126: return "ArrowUp"
        case 18: return "1"
        case 19: return "2"
        case 20: return "3"
        case 21: return "4"
        case 23: return "5"
        case 22: return "6"
        case 26: return "7"
        case 28: return "8"
        case 25: return "9"
        case 3: return "f"
        case 46: return "m"
        case 15: return "r"
        case 14: return "e"
        default: return nil
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        server?.stop()
        server = nil
    }

    private func buildMenu() {
        let mainMenu = NSMenu()

        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        // 2026-12-02：「关于开台直播」「检查更新」挪进一级「关于」菜单（用户指定），
        // 应用菜单只留 设置 / 隐藏 / 退出
        appMenu.addItem(menuItem("设置…", action: "settings", key: ","))
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏开台直播", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "退出开台直播", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        mainMenu.addItem(appItem)

        // 播放：暂停 / 重试 / 画质 / 收藏 / 音量 / 复制 / 浏览器
        // 原「源」菜单只有一项，独占一级菜单浪费横向空间，已并入这里（2026-11-30）
        let playItem = NSMenuItem()
        let playMenu = NSMenu(title: "播放")
        playMenu.addItem(menuItem("暂停 / 继续", action: "pause", key: "p"))
        playMenu.addItem(menuItem("重试当前频道", action: "retry", key: "r", shift: true))
        // 画中画（2026-12-02）：悬浮小窗边看边干活；⇧⌘P 进出，双击面板顶条返回
        playMenu.addItem(menuItem("画中画", action: "pip", key: "p", shift: true))
        playMenu.addItem(.separator())

        // 画质三档：以前只能点控制条或进设置，全屏时得先把控制条呼出来
        let hqItem = NSMenuItem(title: "画质增强", action: nil, keyEquivalent: "")
        let hqMenu = NSMenu(title: "画质增强")
        hqMenu.addItem(menuItem("关", action: "hq-off", key: ""))
        hqMenu.addItem(menuItem("标准", action: "hq-std", key: ""))
        hqMenu.addItem(menuItem("锐化", action: "hq-sharp", key: ""))
        hqItem.submenu = hqMenu
        playMenu.addItem(hqItem)

        playMenu.addItem(menuItem("收藏 / 取消收藏当前频道", action: "fav", key: "d", shift: true))
        playMenu.addItem(.separator())
        playMenu.addItem(menuItem("音量 +", action: "volup", key: "="))
        playMenu.addItem(menuItem("音量 −", action: "voldown", key: "-"))
        playMenu.addItem(.separator())

        // 睡眠定时：看电视看到睡着是刚需，到点只暂停。
        // 2026-11-30 从「显示」挪到这里 —— 它属于播放控制，跟音量/暂停是一类。
        let sleepItem = NSMenuItem(title: "睡眠定时", action: nil, keyEquivalent: "")
        let sleepMenu = NSMenu(title: "睡眠定时")
        sleepMenu.addItem(menuItem("关闭定时", action: "sleep-off", key: ""))
        sleepMenu.addItem(menuItem("30 分钟后暂停", action: "sleep-30", key: ""))
        sleepMenu.addItem(menuItem("60 分钟后暂停", action: "sleep-60", key: ""))
        sleepMenu.addItem(menuItem("90 分钟后暂停", action: "sleep-90", key: ""))
        sleepItem.submenu = sleepMenu
        playMenu.addItem(sleepItem)
        playMenu.addItem(.separator())

        playMenu.addItem(menuItem("复制当前频道直链", action: "copy", key: "c", shift: true))
        playMenu.addItem(menuItem("在浏览器打开当前直链", action: "", key: "o", shift: true,
                                  selector: #selector(openCurrentURLInBrowser(_:))))
        playMenu.addItem(.separator())
        // 播放相关的开关：原来只在设置面板里，看完就忘；菜单里能直接看到勾选状态
        playMenu.addItem(menuItem("硬件解码（VideoToolbox）", action: "hwdec", key: ""))
        playItem.submenu = playMenu
        mainMenu.addItem(playItem)

        // 频道：切台 / 搜索 / 更新清单（原「源」菜单改名扩充）
        let chItem = NSMenuItem()
        let chMenu = NSMenu(title: "频道")
        chMenu.addItem(menuItem("上一频道", action: "prev", key: ""))
        chMenu.addItem(menuItem("下一频道", action: "next", key: ""))
        chMenu.addItem(.separator())
        chMenu.addItem(menuItem("搜索频道", action: "search", key: "f"))
        chMenu.addItem(.separator())
        chMenu.addItem(menuItem("只看收藏", action: "favonly", key: ""))
        chMenu.addItem(.separator())
        chMenu.addItem(menuItem("更新播放清单", action: "update", key: "u", shift: true))
        chMenu.addItem(.separator())
        // 源管理（2026-12-02 从侧边栏按钮改为菜单入口，用户指定）
        chMenu.addItem(menuItem("源管理…", action: "sources", key: ""))
        chItem.submenu = chMenu
        mainMenu.addItem(chItem)

        let viewItem = NSMenuItem()
        let viewMenu = NSMenu(title: "显示")
        viewMenu.delegate = self   // 用它清掉 AppKit 自动注入的英文「Enter Full Screen」

        // 外观类设置从面板搬到菜单（2026-11-30）：主题与列表密度是「看一眼就想改」的，
        // 藏在设置面板里每次都要三步。面板仍然是完整入口（⌘,）。
        let themeItem = NSMenuItem(title: "主题", action: nil, keyEquivalent: "")
        let themeMenu = NSMenu(title: "主题")
        themeMenu.addItem(menuItem("浅色", action: "theme-light", key: ""))
        themeMenu.addItem(menuItem("深色", action: "theme-dark", key: ""))
        themeMenu.addItem(menuItem("跟随系统", action: "theme-system", key: ""))
        themeItem.submenu = themeMenu
        viewMenu.addItem(themeItem)

        let densItem = NSMenuItem(title: "频道列表密度", action: nil, keyEquivalent: "")
        let densMenu = NSMenu(title: "频道列表密度")
        densMenu.addItem(menuItem("标准", action: "density-normal", key: ""))
        densMenu.addItem(menuItem("紧凑", action: "density-compact", key: ""))
        densItem.submenu = densMenu
        viewMenu.addItem(densItem)

        viewMenu.addItem(menuItem("启动时恢复上次频道", action: "resume", key: ""))
        viewMenu.addItem(.separator())

        let rl = NSMenuItem(title: "重新载入", action: #selector(reload(_:)), keyEquivalent: "r")
        rl.target = self  // 不设 target 走 responder chain 无人响应 reload:，菜单会一直无效
        viewMenu.addItem(rl)
        viewMenu.addItem(.separator())
        // 全屏：用「自己的」selector，不能直接用 toggleFullScreen:（2026-11-30 实测）——
        // AppKit 会把 action 为 toggleFullScreen: 的项当成系统项收养，把
        // keyEquivalentModifierMask 改成 .function，菜单里就不显示 ⌃⌘F 了。
        let fs = NSMenuItem(title: "全屏", action: #selector(toggleFullScreenMenu(_:)),
                            keyEquivalent: "f")
        fs.keyEquivalentModifierMask = [.control, .command]
        fs.target = self
        viewMenu.addItem(fs)
        viewItem.submenu = viewMenu
        mainMenu.addItem(viewItem)

        // 高级（原「任务」，2026-12-01 用户指定改名并挪到「显示」后面）：预约/录制与 AI 管家
        let taskItem = NSMenuItem()
        let taskMenu = NSMenu(title: "高级")
        taskMenu.addItem(menuItem("预约节目…", action: "book", key: "b", shift: true))
        taskMenu.addItem(menuItem("录制任务…", action: "rec", key: "t", shift: true))
        taskMenu.addItem(menuItem("AI 节目管家…", action: "ai", key: "a", shift: true))
        taskMenu.addItem(menuItem("一起看…", action: "watch", key: "w", shift: true))
        taskMenu.addItem(menuItem("节目指南…", action: "epggrid", key: "g", shift: true))
        taskMenu.addItem(.separator())
        taskMenu.addItem(menuItem("打开录制文件夹", action: "", key: "",
                                  selector: #selector(openRecFolderInFinder(_:))))
        taskItem.submenu = taskMenu
        mainMenu.addItem(taskItem)

        // 关于（2026-12-02 用户指定：「显示」右边一档）：标准关于面板 + 检查更新
        let abtItem = NSMenuItem()
        let abtMenu = NSMenu(title: "关于")
        let abtPanel = NSMenuItem(
            title: "关于开台直播",
            action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)),
            keyEquivalent: "")
        abtPanel.target = NSApp   // action 为 nil 时该项是灰的（点不动）
        abtMenu.addItem(abtPanel)
        abtMenu.addItem(.separator())
        abtMenu.addItem(menuItem("检查更新", action: "checkupd", key: "u"))
        abtItem.submenu = abtMenu
        mainMenu.addItem(abtItem)

        // AppKit 会在窗口成为 key 之后往菜单里注入系统项（全屏、AutoFill、听写、表情）。
        // 注入时机晚于 buildMenu，所以先延迟清一次；menuWillOpen 里再兜一次底。
        let vm = viewMenu
        for delay in [1.0, 3.0, 6.0] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
                AppDelegate.stripSystemItems(vm)
            }
        }

        // 每个子菜单都挂 delegate：清理系统注入项要覆盖全部菜单，
        // 顺便让 menuWillOpen/menuNeedsUpdate 里的自检对每个菜单都生效
        mainMenu.items.compactMap { $0.submenu }.forEach { $0.delegate = self }

        // 关掉自动启用校验（2026-11-20 实锤）：这些菜单项都是 target=self + menuAction:，
        // 但 AppKit 的 autoenable 会把它们判成「不可用」——界面上整片灰、鼠标点不动、
        // 快捷键也不响应（用户截图就是这个现象）。项的启用状态由我们自己掌握（恒 true）。
        // 2026-11-20 原本「编辑」菜单因走响应链不受影响而缺席；该菜单已于 2026-12-02 移除，
        // 剪贴板快捷键由 EditingWebView.performKeyEquivalent 兜底。
        [appMenu, playMenu, chMenu, viewMenu, abtMenu].forEach { $0.autoenablesItems = false }
        NSApp.mainMenu = mainMenu
    }

    /// 菜单项统一走 representedObject 里的动作名，转发给网页端的 window.__kaitaiMenu
    private func menuItem(_ title: String, action: String, key: String, shift: Bool = false,
                          selector: Selector? = nil) -> NSMenuItem {
        let act = selector ?? #selector(menuAction(_:))
        let item = NSMenuItem(title: title, action: act, keyEquivalent: key)
        item.target = self
        item.isEnabled = true      // 菜单已关自动校验，启用状态由这里说了算
        item.representedObject = action
        if shift { item.keyEquivalentModifierMask = [.command, .shift] }
        return item
    }

    /// 任务菜单「打开录制文件夹」：原生直达 Finder，不依赖网页
    @objc private func openRecFolderInFinder(_ sender: NSMenuItem) {
        #if EMBEDDED
        if let err = RecordingManager.shared.openRoot() {
            NSLog("[IPTV] 打开录制文件夹失败: %@", err)
        }
        #endif
    }

    /// 「在浏览器打开当前直链」：先从网页取当前频道的 url，再交给系统默认浏览器
    /// （WKWebView 不会自动响应 target=_blank，必须走 NSWorkspace）
    @objc private func openCurrentURLInBrowser(_ sender: NSMenuItem) {        webView?.evaluateJavaScript(
            "window.__kaitaiCurrentURL ? window.__kaitaiCurrentURL() : '';",
            completionHandler: { result, _ in
                guard let s = result as? String, !s.isEmpty,
                      let url = URL(string: s) else {
                    NSLog("[IPTV] 浏览器打开失败：当前没有可打开的直链")
                    return
                }
                NSLog("[IPTV] 交给浏览器: %@", url.absoluteString)
                NSWorkspace.shared.open(url)
            })
    }

    /// 把动作名包成一段 JS 调用。
    /// 坑（2026-11-30 实锤）：网页端签名是 `function (action)`，switch 比的是**字符串**。
    /// 之前这里传的是数组 `["fav"]`，switch 永远匹配不上 —— 菜单点了没反应、
    /// sendAction 却返回 true，日志里也看不出问题，藏了很久。这里必须传裸字符串。
    private func menuCall(_ act: String) -> String {
        let data = (try? JSONSerialization.data(withJSONObject: act,
                                                options: .fragmentsAllowed)) ?? Data()
        let lit = String(data: data, encoding: .utf8) ?? "\"\""
        return "window.__kaitaiMenu && window.__kaitaiMenu(\(lit));"
    }

    /// 按网页上报的状态刷新菜单勾选。
    /// 菜单开合是同步的，不能等网页回话，所以状态由网页在设置变化时主动推过来（uistate）。
    private func refreshMenuStates() {
        guard let main = NSApp.mainMenu else { return }
        let theme = uiState["theme"] as? String ?? "light"
        let density = uiState["density"] as? String ?? "normal"
        func mark(_ item: NSMenuItem, _ on: Bool) { item.state = on ? .on : .off }
        func walk(_ menu: NSMenu) {
            for it in menu.items {
                if let act = it.representedObject as? String {
                    switch act {
                    case "theme-light":   mark(it, theme == "light")
                    case "theme-dark":    mark(it, theme == "dark")
                    case "theme-system":  mark(it, theme == "system")
                    case "density-normal":  mark(it, density == "normal")
                    case "density-compact": mark(it, density == "compact")
                    case "favonly": mark(it, (uiState["favOnly"] as? Bool) ?? false)
                    case "resume":  mark(it, (uiState["resume"] as? Bool) ?? false)
                    case "hwdec":   mark(it, (uiState["hwdec"] as? Bool) ?? false)
                    default: break
                    }
                }
                if let sub = it.submenu { walk(sub) }
            }
        }
        walk(main)
    }

    @objc private func menuAction(_ sender: NSMenuItem) {
        guard let act = sender.representedObject as? String else {
            NSLog("[IPTV] 菜单动作缺失 representedObject")
            return
        }
        NSLog("[IPTV] 菜单动作: %@", act)
        lastMenuAction = act
        webView?.evaluateJavaScript(menuCall(act),
            completionHandler: { _, err in
                if let err {
                    NSLog("[IPTV] 菜单 JS 执行失败: %@", err.localizedDescription)
                }
            })
    }

    /// AppKit 往菜单里塞系统项：view 菜单一个「全屏」、编辑菜单一堆 AutoFill/听写/表情。
    /// 坑：注入项的标题会跟随系统语言——中文系统下是「全屏」而不是 "Enter Full Screen"，
    /// 所以不能按英文标题匹配（2026-11-30 实测踩到，菜单里出现两个「全屏」）。
    /// 改为按 action 识别：自建项用的是 toggleFullScreenMenu(_:)，同 action 的即系统注入项。
    func menuWillOpen(_ menu: NSMenu) {
        AppDelegate.stripSystemItems(menu)
        refreshMenuStates()
        if ProcessInfo.processInfo.environment["IPTV_MENU_DEBUG"] != nil {
            for it in menu.items where !it.isSeparatorItem {
                let t = it.target
                let ok = (t != nil && it.action != nil) ? t!.responds(to: it.action!) : false
                NSLog("[IPTV] 开菜单[%@] %@ enabled=%@ target=%@ responds=%@ auto=%@",
                      menu.title, it.title, it.isEnabled ? "yes" : "no",
                      t.map { String(describing: type(of: $0)) } ?? "nil",
                      ok ? "yes" : "no", menu.autoenablesItems ? "on" : "off")
            }
        }
    }

    /// NSMenuDelegate 里真正「显示前必调」的是这个：AppKit 注入系统项的时机
    /// 在窗口成为 key 之后（实测启动 1~3 秒内都有可能），光靠 buildMenu 里的
    /// 定时清理会漏。这里每次要显示前再清一遍，保证用户看到的是唯一那份。
    func menuNeedsUpdate(_ menu: NSMenu) {
        AppDelegate.stripSystemItems(menu)
    }

    static func stripSystemItems(_ menu: NSMenu) {
        // 全屏项：自建项的 action 是 toggleFullScreenMenu(_:)。AppKit 会把它
        // 「克隆」一份插到前面，并且把克隆体的 keyEquivalentModifierMask 改成 .function
        // （菜单里就不显示 ⌃⌘F 了）—— 两份的 action 完全一样，只能靠掩码区分：
        // 保留带 ⌘ 的那份，其余删掉。
        let fsItems = menu.items.filter { $0.action == #selector(toggleFullScreenMenu(_:)) }
        if fsItems.count > 1 {
            let keep = fsItems.first { $0.keyEquivalentModifierMask.contains(.command) } ?? fsItems[0]
            fsItems.filter { $0 !== keep }.forEach { menu.removeItem($0) }
        }
        // 系统塞进「编辑」的：自动填充、听写、表情符号。直播软件用不上，留着只是噪音
        let junk: Set<String> = ["AutoFill", "Start Dictation…", "Start Dictation", "Emoji & Symbols"]
        menu.items.filter { junk.contains($0.title) }.forEach { menu.removeItem($0) }
    }

    /// 菜单「显示 → 全屏」用这个（刻意与系统 selector 区分，见 buildMenu 里的说明）。
    /// 注意：类里**不要**再定义名为 `toggleFullScreen:` 的方法 —— AppKit 会把菜单里
    /// action 为它的项当成系统项收养并改写快捷键掩码，这个坑 2026-11-30 踩过一次。
    @objc private func toggleFullScreenMenu(_ sender: Any?) {
        window?.toggleFullScreen(nil)
    }

    @objc private func reload(_ sender: Any?) {
        webView?.reload()
    }

    /// 前端页面一律用 app 包内副本：包内前端与二进制同版本发布，装完即生效。
    ///
    /// 历史坑（2026-11-24 修）：旧实现优先用 `~/Library/Application Support/IPTVWeb/`
    /// 下的 index.html，只要该文件存在就完全忽略包内前端。结果是——用户重装新版 App
    /// 后界面仍是旧页面（音量键点了没反应，连查三次才定位），每次改前端还得手工 cp 一次，
    /// 漏一次就静默失效且无任何报错。
    /// 现在那个目录只承担「用户数据」职责：`playlists/` 作为 overlay（见 StaticServer）。
    private static func contentRoot() -> URL {
        let fm = FileManager.default
        if let res = Bundle.main.resourceURL?.appendingPathComponent("web", isDirectory: true),
           fm.fileExists(atPath: res.appendingPathComponent("index.html").path) {
            return res
        }
        return Bundle.main.bundleURL
    }

    /// 可写目录：只放更新下来的 playlists/，不复制整站
    private static func writableRoot() -> URL {
        let dir = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/Application Support/IPTVWeb", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()

/// 画中画面板顶部拖动条：拖动移动面板，双击返回主窗口
final class PipBarView: NSView {
    var onReturn: (() -> Void)?
    private let label = NSTextField(labelWithString: "画中画 · 双击返回主窗口")

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor(white: 0.08, alpha: 0.96).cgColor
        label.font = NSFont.systemFont(ofSize: 11)
        label.textColor = NSColor(white: 0.85, alpha: 1)
        label.frame = NSRect(x: 8, y: (frameRect.height - 14) / 2,
                             width: frameRect.width - 16, height: 14)
        addSubview(label)
        autoresizingMask = [.width]
    }
    required init?(coder: NSCoder) { fatalError("unsupported") }

    override func mouseDown(with event: NSEvent) {
        let now = Date()
        window?.performDrag(with: event)
        if now.timeIntervalSince(lastClick) < 0.35 { onReturn?() }   // 双击返回
        lastClick = now
    }
    private var lastClick = Date.distantPast
}
