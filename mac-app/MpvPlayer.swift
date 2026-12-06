// 内嵌播放内核（libmpv）
//
// 只在 VARIANT=embedded 时参与编译（-D EMBEDDED），精简版完全不含这段代码，包体积不受影响。
//
// 渲染路径（2026-12-02 改为 GPU 优先）：
//   画质增强的 scale / cscale / deband / sharpen 全是 mpv 的 GPU renderer 选项，
//   软件渲染（MPV_RENDER_API_TYPE_SW）根本不读它们——按钮切了档位但画面纹丝不动。
//   现在优先走离屏 GPU 渲染：
//     - 建一个不挂视图的 NSOpenGLContext（3.2 core），避免「NSOpenGLView 叠在
//       layer-backed WKWebView 上黑屏」的老坑；视图层级完全不动。
//     - mpv 用 API_TYPE=opengl 渲到自建 FBO，glReadPixels 读回内存，包成 CGImage
//       塞给 layer.contents —— 显示链路和以前一模一样。
//     - GPU 真正在跑，画质参数生效；硬解也能走 videotoolbox 的零拷贝 interop。
//   如果 OpenGL context / render context 建不起来，自动回退到原来的软件渲染，
//   保证老机器上还能播（只是画质按钮不生效）。
//
// 为什么每帧单独分配缓冲：CALayer 会按 CGImage 的对象身份缓存 GPU 纹理。
// 如果复用几块缓冲原地改写像素，CA 展示的可能还是几帧前的旧纹理——
// 实测表现是「画面冻在上一任频道的帧 + 偶尔闪烁」。每帧一个新 CGImage，
// CA 必然重传纹理；旧图像在 layer 换 contents 后销毁，releaseData 把内存还回去。

#if EMBEDDED

import AppKit
import ImageIO
import Darwin
// gl* 函数与常量由 mpv-bridge.h 里的 <OpenGL/gl3.h> 桥接进来
// libmpv 的 C 接口由 mpv-bridge.h 桥接进来（见该文件注释），这里不需要 import 任何模块

// mpv OpenGL renderer 的 get_proc_address 回调：OpenGL 是系统库，符号都在
// 进程里，dlsym(RTLD_DEFAULT) 就能拿到——这也是 mpv 官方 macOS 示例的做法。
// RTLD_DEFAULT 在 Darwin 上是 (void*)-2。
private let mpvGLGetProc: @convention(c) (UnsafeMutableRawPointer?, UnsafePointer<CChar>?) -> UnsafeMutableRawPointer? = { _, name in
    guard let name else { return nil }
    return dlsym(UnsafeMutableRawPointer(bitPattern: -2), name)
}

final class MpvPlayerView: NSView {

    // MARK: 对外回调

    /// 出第一帧画面（此时才把视图显示出来，之前让网页的「正在连接…」盖着）
    var onFirstFrame: (() -> Void)?
    /// 失败：给出人话
    var onFailed: ((String) -> Void)?
    /// 正常播完 / 被停止
    var onEnded: (() -> Void)?

    // MARK: 内部状态

    private var mpv: OpaquePointer?
    private var rctx: OpaquePointer?

    // GPU 渲染资源：离屏 context + FBO。nil 说明回退到了软件渲染。
    private var glCtx: NSOpenGLContext?
    private var glFBO: GLuint = 0
    private var glTex: GLuint = 0
    private var glVAO: GLuint = 0
    private var gpuW = 0
    private var gpuH = 0
    private var useGPU = false

    private var bufW = 0
    private var bufH = 0
    private var bufStride = 0

    private var playing = false
    private var gotFirstFrame = false
    private var dumpedFrame = false
    private var dumpedFrame2 = false
    private var playStart = Date()
    private var loadTimeout: DispatchWorkItem?
    private let renderQueue = DispatchQueue(label: "kaitai.mpv.render")
    private var renderPending = false
    private static let swFormat = strdup("rgb0")!

    // MARK: 初始化

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor.black.cgColor
        layer?.contentsGravity = .resize
        layer?.magnificationFilter = .linear
        layer?.minificationFilter = .linear
        layer?.isOpaque = true
        // 和网页里 .screen 的圆角对齐，否则四角会露出直角
        layer?.cornerRadius = 12
        layer?.masksToBounds = true
        addSubview(logoView)
        setupMPV()
    }

    required init?(coder: NSCoder) {
        fatalError("不支持从 nib 创建")
    }

    override var isOpaque: Bool { true }

    deinit {
        loadTimeout?.cancel()
    }

    // MARK: mpv 生命周期

    private func setupMPV() {
        guard let h = mpv_create() else {
            NSLog("[mpv] mpv_create 失败")
            return
        }
        mpv = h

        // vo=libmpv 是 render API 的前提；idle=yes 让 END_FILE 之后句柄还活着，
        // 可以继续 loadfile 下一个台，不用重建内核。
        mpv_set_option_string(h, "vo", "libmpv")
        mpv_set_option_string(h, "idle", "yes")
        mpv_set_option_string(h, "keep-open", "no")
        mpv_set_option_string(h, "terminal", "no")
        // 环境变量 KAITAI_HWDEC=no 可强制软解（调试 GPU 渲染 interop 问题时用）
        let hwdec = ProcessInfo.processInfo.environment["KAITAI_HWDEC"] ?? "videotoolbox"
        mpv_set_option_string(h, "hwdec", hwdec)
        // 环境变量 IPTV_HQ=off|std|sharp 用于自检时锁定画质档位，参数和前端
        // web/js/20-pwa-boot.js 的 HQ_BASE/HQ_OFF 保持一致，验证 GPU renderer 真在读。
        if let hq = ProcessInfo.processInfo.environment["IPTV_HQ"], !hq.isEmpty {
            applyHQToNative(h, hq)
        }
        mpv_set_option_string(h, "audio-client-name", "开台直播")
        mpv_set_option_string(h, "cache", "yes")
        mpv_set_option_string(h, "demuxer-max-bytes", "48MiB")
        mpv_set_option_string(h, "network-timeout", "15")
        // 咪咕 GSLB 会 302 到多个边缘节点，部分边缘是死的（404/无响应）——
        // 一次请求撞上就整场失败。开 ffmpeg 层自动重连，让播放器自己换边重试。
        mpv_set_option_string(
            h, "demuxer-lavf-o",
            "reconnect_streamed=1,reconnect_delay_max=3,http_multiple=1")
        // 不需要 youtube-dl 那套；不关的话每个地址都会先被 ytdl_hook 试一遍
        mpv_set_option_string(h, "ytdl", "no")
        // 不少 IPTV 源站会按 UA 挑人，装成常见播放器更稳
        mpv_set_option_string(
            h, "user-agent",
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 "
            + "(KHTML, like Gecko) Version/17.0 Safari/605.1.15")

        let rc = mpv_initialize(h)
        guard rc >= 0 else {
            NSLog("[mpv] mpv_initialize 失败: %@", String(cString: mpv_error_string(rc)))
            return
        }
        mpv_request_log_messages(h, "warn")
        // 自检用：初始化后用 setProperty（与前端按钮 setopt 同一条路径）设档位，
        // 用来验证「运行时切档」是否真的让 GPU renderer 重读参数。
        if let hq = ProcessInfo.processInfo.environment["IPTV_HQ_RUNTIME"], !hq.isEmpty {
            applyHQRuntime(h, hq)
        }
        setupRenderContext()
        startEventLoop()
    }

    /// 自检：运行时 setProperty 设画质档位（等价于前端 applyVideoQuality 的 setopt）
    private func applyHQRuntime(_ h: OpaquePointer, _ level: String) {
        let off = ["scale": "lanczos", "cscale": "bilinear", "dscale": "mitchell",
                   "sigmoid-upscaling": "no", "correct-downscaling": "no",
                   "deband": "no", "sharpen": "0"]
        let std = ["scale": "ewa_lanczossharp", "cscale": "ewa_lanczossoft",
                   "dscale": "mitchell", "sigmoid-upscaling": "yes",
                   "correct-downscaling": "yes", "deband": "yes",
                   "deband-iterations": "4", "deband-threshold": "64",
                   "deband-grain": "24", "sharpen": "0"]
        let sharpVal = ProcessInfo.processInfo.environment["IPTV_SHARPEN"] ?? "2.0"
        let sharp = std.merging(["sharpen": sharpVal]) { _, new in new }
        let map = level == "sharp" ? sharp : (level == "std" ? std : off)
        for (k, v) in map {
            let rc = mpv_set_property_string(h, k, v)
            if rc < 0 { NSLog("[mpv] 运行时 setopt %@=%@ 失败: %@", k, v, String(cString: mpv_error_string(rc))) }
        }
        NSLog("[mpv] 运行时画质档位: %@ (%d 项)", level, map.count)
    }

    /// 自检用：把画质档位直接写进 mpv 选项（与前端 HQ_BASE/HQ_OFF 同参）。
    private func applyHQToNative(_ h: OpaquePointer, _ level: String) {
        let off = ["scale": "lanczos", "cscale": "bilinear", "dscale": "mitchell",
                   "sigmoid-upscaling": "no", "correct-downscaling": "no",
                   "deband": "no", "sharpen": "0"]
        let std = ["scale": "ewa_lanczossharp", "cscale": "ewa_lanczossoft",
                   "dscale": "mitchell", "sigmoid-upscaling": "yes",
                   "correct-downscaling": "yes", "deband": "yes",
                   "deband-iterations": "4", "deband-threshold": "64",
                   "deband-grain": "24", "sharpen": "0"]
        let sharp = std.merging(["sharpen": "0.35"]) { _, new in new }
        let map = level == "sharp" ? sharp : (level == "std" ? std : off)
        for (k, v) in map { mpv_set_option_string(h, k, v) }
        NSLog("[mpv] 自检画质档位: %@ (%d 项)", level, map.count)
    }

    private func setupRenderContext() {
        guard let mpv else { return }
        // GPU 优先；建不起来就回退软件渲染，保证老机器还能播。
        // 关键：libmpv 的 OpenGL render context 要求「创建线程 == 渲染线程」，
        // 否则 mpv 内部建纹理时报 INVALID_FRAMEBUFFER_OPERATION。
        // 这里用 renderQueue.sync 把创建和后续 renderFrame 钉在同一线程。
        var ok = false
        renderQueue.sync { ok = self.setupGPURenderContext(mpv) }
        if ok { return }
        setupSWRenderContext(mpv)
    }

    /// 离屏 OpenGL context + FBO。视图本身仍是 layer-backed NSView，
    /// 只是借 GPU renderer 算画质，读回像素后照旧走 layer.contents。
    private func setupGPURenderContext(_ mpv: OpaquePointer) -> Bool {
        // 3.2 core profile：mpv 的 GPU renderer 最低要求；不挂视图所以不会黑屏。
        // 属性必须成对写：NSOpenGLPFAOpenGLProfile(=99) 是 key，
        // kCGLOpenGLProfileVersion3_2Core(=0x3200) 是 value——漏 key 会 PF 创建失败。
        let attrs: [NSOpenGLPixelFormatAttribute] = [99, 0x3200, 0]
        guard let pf = NSOpenGLPixelFormat(attributes: attrs),
              let ctx = NSOpenGLContext(format: pf, share: nil) else {
            NSLog("[mpv] GPU: 建 OpenGL 3.2 context 失败，回退软件渲染")
            return false
        }
        ctx.makeCurrentContext()
        glCtx = ctx

        // 3.2 core profile 强制要求 VAO：没有绑定 VAO 时任何 draw call 都会
        // INVALID_OPERATION，mpv 建内部纹理时就会踩到 INVALID_FRAMEBUFFER_OPERATION。
        glGenVertexArrays(1, &glVAO)
        glBindVertexArray(glVAO)

        let initPtr = UnsafeMutablePointer<mpv_opengl_init_params>.allocate(capacity: 1)
        initPtr.initialize(to: mpv_opengl_init_params(
            get_proc_address: mpvGLGetProc,
            get_proc_address_ctx: nil))
        defer { initPtr.deinitialize(count: 1); initPtr.deallocate() }
        let apiType = strdup(MPV_RENDER_API_TYPE_OPENGL)!
        defer { free(apiType) }

        var newCtx: OpaquePointer?
        var params = [
            mpv_render_param(type: MPV_RENDER_PARAM_API_TYPE,
                             data: UnsafeMutableRawPointer(apiType)),
            mpv_render_param(type: MPV_RENDER_PARAM_OPENGL_INIT_PARAMS,
                             data: UnsafeMutableRawPointer(initPtr)),
            mpv_render_param(type: MPV_RENDER_PARAM_INVALID, data: nil)
        ]
        let rc = mpv_render_context_create(&newCtx, mpv, &params)
        guard rc >= 0, let out = newCtx else {
            NSLog("[mpv] GPU: render_context_create 失败: %@，回退软件渲染",
                  String(cString: mpv_error_string(rc)))
            glCtx = nil
            return false
        }
        rctx = out
        useGPU = true
        bindRenderUpdateCallback(out)
        NSLog("[mpv] 渲染器就绪（GPU / OpenGL 离屏 FBO，画质增强生效）")
        return true
    }

    /// 原来的软件渲染路径，作为 GPU 不可用时的兜底
    private func setupSWRenderContext(_ mpv: OpaquePointer) {
        let apiType = strdup(MPV_RENDER_API_TYPE_SW)!
        defer { free(apiType) }

        var newCtx: OpaquePointer?
        var params = [
            mpv_render_param(type: MPV_RENDER_PARAM_API_TYPE,
                             data: UnsafeMutableRawPointer(apiType)),
            mpv_render_param(type: MPV_RENDER_PARAM_INVALID, data: nil)
        ]
        let rc = mpv_render_context_create(&newCtx, mpv, &params)
        guard rc >= 0, let ctx = newCtx else {
            NSLog("[mpv] render_context_create 失败: %@", String(cString: mpv_error_string(rc)))
            return
        }
        rctx = ctx
        useGPU = false
        bindRenderUpdateCallback(ctx)
        NSLog("[mpv] 渲染器就绪（software，画质增强不可用）")
    }

    private func bindRenderUpdateCallback(_ ctx: OpaquePointer) {
        mpv_render_context_set_update_callback(
            ctx,
            { rawCtx in
                guard let rawCtx else { return }
                let view = Unmanaged<MpvPlayerView>.fromOpaque(rawCtx).takeUnretainedValue()
                view.requestRender()
            },
            Unmanaged.passUnretained(self).toOpaque())
    }

    /// 按视口尺寸（上限 1080p）准备 FBO + 纹理。尺寸变了就重建。
    private func ensureFBO(_ w: Int32, _ h: Int32) {
        if glFBO != 0, gpuW == Int(w), gpuH == Int(h) { return }
        glCtx?.makeCurrentContext()
        if glFBO != 0 { var f = glFBO; glDeleteFramebuffers(1, &f) }
        if glTex != 0 { var t = glTex; glDeleteTextures(1, &t) }

        glGenFramebuffers(1, &glFBO)
        glGenTextures(1, &glTex)
        glBindTexture(GLenum(GL_TEXTURE_2D), glTex)
        glTexImage2D(GLenum(GL_TEXTURE_2D), 0, GLint(GL_RGBA8), w, h, 0,
                     GLenum(GL_RGBA), GLenum(GL_UNSIGNED_BYTE), nil)
        glTexParameteri(GLenum(GL_TEXTURE_2D), GLenum(GL_TEXTURE_MIN_FILTER), GLint(GL_LINEAR))
        glTexParameteri(GLenum(GL_TEXTURE_2D), GLenum(GL_TEXTURE_MAG_FILTER), GLint(GL_LINEAR))
        glBindFramebuffer(GLenum(GL_FRAMEBUFFER), glFBO)
        glFramebufferTexture2D(GLenum(GL_FRAMEBUFFER), GLenum(GL_COLOR_ATTACHMENT0),
                               GLenum(GL_TEXTURE_2D), glTex, 0)
        let status = glCheckFramebufferStatus(GLenum(GL_FRAMEBUFFER))
        if status != GL_FRAMEBUFFER_COMPLETE {
            NSLog("[mpv] GPU: FBO 不完整 status=%d", status)
        }
        gpuW = Int(w)
        gpuH = Int(h)
    }

    private func startEventLoop() {
        guard mpv != nil else { return }
        // 故意强持有 self：这条线程是 mpv_wait_event(-1) 的阻塞循环，一旦 self 先被释放、
        // 而 mpv_terminate_destroy 又跑过了，下一个 event 就是野指针。视图本来就和
        // app 同生命周期，让它活着最省事，进程退出时由系统回收。
        Thread.detachNewThread { [self] in
            while let h = mpv {
                guard let evPtr = mpv_wait_event(h, -1) else { break }
                let ev = evPtr.pointee
                if ev.event_id == MPV_EVENT_NONE { continue }
                handle(ev)
            }
        }
    }

    private func handle(_ ev: mpv_event) {
        switch ev.event_id {
        case MPV_EVENT_END_FILE:
            guard let raw = ev.data else { return }
            let ef = raw.assumingMemoryBound(to: mpv_event_end_file.self).pointee
            // STOP / QUIT 是我们自己切台触发的，不算失败
            if ef.reason == MPV_END_FILE_REASON_ERROR {
                let msg = String(cString: mpv_error_string(ef.error))
                NSLog("[mpv] 播放失败: %@", msg)
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    self.loadTimeout?.cancel()
                    self.playing = false
                    self.onFailed?(msg)
                }
            } else if ef.reason == MPV_END_FILE_REASON_EOF {
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    self.loadTimeout?.cancel()
                    self.playing = false
                    self.onEnded?()
                }
            }

        case MPV_EVENT_LOG_MESSAGE:
            guard let raw = ev.data else { return }
            let lm = raw.assumingMemoryBound(to: mpv_event_log_message.self).pointee
            if let prefix = lm.prefix, let text = lm.text {
                let line = String(cString: text).trimmingCharacters(in: .whitespacesAndNewlines)
                if !line.isEmpty {
                    NSLog("[mpv/%@] %@", String(cString: prefix), line)
                }
            }

        case MPV_EVENT_SHUTDOWN:
            NSLog("[mpv] 内核退出")

        default:
            break
        }
    }

    // MARK: 播放控制

    func play(_ url: String) {
        NSLog("[mpv] play: %@", url)
        guard mpv != nil, rctx != nil else {
            onFailed?("播放内核没起来")
            return
        }
        playing = true
        gotFirstFrame = false
        dumpedFrame = false   // 自检用：每个台的第一帧都落一次盘
        dumpedFrame2 = false
        playStart = Date()
        mpv_set_property_string(mpv, "pause", "no")   // 换台自动解除暂停

        // 先把上一任频道的画面擦掉，别让「正在连接…」底下透出旧帧
        DispatchQueue.main.async { [weak self] in
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            self?.layer?.contents = nil
            CATransaction.commit()
        }

        runCommand(["loadfile", url, "replace"])

        loadTimeout?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self else { return }
            // 有些源连得上但一直没画面（限速、卡在第一帧），不能无限等
            guard self.playing, !self.gotFirstFrame else { return }
            self.playing = false
            self.runCommand(["stop"])
            self.onFailed?("12 秒内没有出画面——源站可能已下线、限速，或这条线路当前拥堵。")
        }
        loadTimeout = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 12, execute: work)
    }

    func stop() {
        loadTimeout?.cancel()
        playing = false
        gotFirstFrame = false
        runCommand(["stop"])
        DispatchQueue.main.async { [weak self] in
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            self?.layer?.contents = nil
            CATransaction.commit()
        }
    }

    func setPaused(_ paused: Bool) {
        guard let h = mpv else { return }
        mpv_set_property_string(h, "pause", paused ? "yes" : "no")
    }

    // Restricted to the exact loaded source; unknown/unseekable streams fail closed.
    func watchPosition(expectedURL: String) -> [String: Any] {
        guard let h = mpv, playing, gotFirstFrame,
              let path = mpv_get_property_string(h, "path") else { return ["ok": false] }
        defer { mpv_free(path) }
        guard String(cString: path) == expectedURL else { return ["ok": false] }
        var position: Double = 0, duration: Double = 0
        var seekable: Int32 = 0, paused: Int32 = 0
        guard mpv_get_property(h, "time-pos", MPV_FORMAT_DOUBLE, &position) >= 0,
              mpv_get_property(h, "duration", MPV_FORMAT_DOUBLE, &duration) >= 0,
              mpv_get_property(h, "seekable", MPV_FORMAT_FLAG, &seekable) >= 0,
              mpv_get_property(h, "pause", MPV_FORMAT_FLAG, &paused) >= 0,
              seekable != 0, position.isFinite, duration.isFinite,
              position >= 0, duration > 0, position <= duration else { return ["ok": false] }
        return ["ok": true, "seconds": position, "duration": duration, "paused": paused != 0]
    }

    func watchSeek(expectedURL: String, seconds: Double) -> Bool {
        let state = watchPosition(expectedURL: expectedURL)
        guard state["ok"] as? Bool == true, state["paused"] as? Bool == false,
              let duration = state["duration"] as? Double,
              seconds.isFinite, seconds >= 0, seconds <= duration, let h = mpv else { return false }
        var value = seconds
        return mpv_set_property(h, "time-pos", MPV_FORMAT_DOUBLE, &value) >= 0
    }

    // MARK: 频道台标（画面右上角，IPTV 标配）

    private let logoView: NSImageView = {
        let v = NSImageView()
        v.translatesAutoresizingMaskIntoConstraints = false
        v.alphaValue = 0.85
        v.isHidden = true
        return v
    }()
    private var logoURL: URL?

    /// 播放时显示当前频道台标；url 为空或下载失败时隐藏
    func setLogo(_ urlString: String?) {
        guard let s = urlString?.trimmingCharacters(in: .whitespaces), !s.isEmpty,
              let url = URL(string: s) else {
            DispatchQueue.main.async { [logoView] in logoView.isHidden = true }
            logoURL = nil
            return
        }
        if logoURL == url { return }   // 同一台重复播放不打扰
        logoURL = url
        DispatchQueue.main.async { [logoView] in logoView.isHidden = true }
        URLSession.shared.dataTask(with: url) { data, resp, _ in
            guard let data, data.count > 64,
                  (resp as? HTTPURLResponse)?.statusCode == 200,
                  let img = NSImage(data: data) else { return }
            DispatchQueue.main.async {
                guard self.logoURL == url else { return }   // 已换台，丢弃旧图
                self.logoView.image = img
                self.layoutLogo()
                self.logoView.isHidden = false
            }
        }.resume()
    }

    /// 台标贴右上角，宽度约画面 14%，高度等比
    private func layoutLogo() {
        guard let img = logoView.image else { return }
        let maxW = bounds.width * 0.14
        let maxH = bounds.height * 0.14
        let ratio = img.size.width > 0 ? img.size.height / img.size.width : 0.5
        var w = maxW
        var h = w * ratio
        if h > maxH { h = maxH; w = h / ratio }
        logoView.frame = NSRect(x: bounds.width - w - bounds.width * 0.02,
                                y: bounds.height - h - bounds.height * 0.03,
                                width: w, height: h)
    }

    /// 运行时改 mpv 属性（设置面板的硬解开关走这里）
    func setOption(_ key: String, _ value: String) {
        guard let h = mpv else { return }
        let rc = mpv_set_property_string(h, key, value)
        if rc < 0 {
            NSLog("[mpv] setopt %@=%@ 失败: %@", key, value, String(cString: mpv_error_string(rc)))
        }
    }

    func setVolume(_ v: Double) {
        guard let h = mpv else { return }
        var value = max(0, min(100, v))
        mpv_set_property(h, "volume", MPV_FORMAT_DOUBLE, &value)
    }

    private func runCommand(_ args: [String]) {
        guard let h = mpv else { return }
        let owned: [UnsafeMutablePointer<CChar>?] = args.map { strdup($0) }
        defer { for p in owned { if let p { free(p) } } }
        var cargs: [UnsafePointer<CChar>?] = owned.map { $0.map { UnsafePointer($0) } }
        cargs.append(nil)
        let rc = mpv_command(h, &cargs)
        if rc < 0 {
            NSLog("[mpv] command %@ 失败: %@",
                  args.first ?? "-", String(cString: mpv_error_string(rc)))
        }
    }

    // MARK: 渲染

    private func requestRender() {
        guard rctx != nil, playing else { return }
        if renderPending { return }
        renderPending = true
        renderQueue.async { [weak self] in
            guard let self else { return }
            self.renderPending = false
            self.renderFrame()
        }
    }

    /// 视口尺寸变化（窗口拉伸、网页布局变动）时重渲一帧
    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        if !logoView.isHidden { layoutLogo() }
        requestRender()
    }

    override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        requestRender()
    }

    /// GPU 路径：mpv 渲到离屏 FBO → glReadPixels 读回 RGBA → makeImage 走原显示链路。
    /// 不翻转：mpv 的 GPU renderer 在渲染到 FBO 时已经按图像正常方向写入，
    /// glReadPixels 读回即 CGImage 期望的顶行优先顺序（实测：再翻一次直播画面会倒）。
    private func renderGPU(_ w: Int, _ h: Int, _ mem: UnsafeMutableRawPointer) -> Bool {
        guard let rctx, let glCtx else { return false }
        glCtx.makeCurrentContext()
        glBindVertexArray(glVAO)
        ensureFBO(Int32(w), Int32(h))

        let fboPtr = UnsafeMutablePointer<mpv_opengl_fbo>.allocate(capacity: 1)
        fboPtr.initialize(to: mpv_opengl_fbo(fbo: Int32(glFBO), w: Int32(w), h: Int32(h),
                                             internal_format: GLint(GL_RGBA8)))
        let blockPtr = UnsafeMutablePointer<CInt>.allocate(capacity: 1)
        blockPtr.pointee = 0
        defer { fboPtr.deinitialize(count: 1); fboPtr.deallocate(); blockPtr.deallocate() }
        var params = [
            mpv_render_param(type: MPV_RENDER_PARAM_OPENGL_FBO,
                             data: UnsafeMutableRawPointer(fboPtr)),
            mpv_render_param(type: MPV_RENDER_PARAM_BLOCK_FOR_TARGET_TIME,
                             data: UnsafeMutableRawPointer(blockPtr)),
            mpv_render_param(type: MPV_RENDER_PARAM_INVALID, data: nil)
        ]
        let rc = mpv_render_context_render(rctx, &params)
        guard rc >= 0 else {
            NSLog("[mpv] GPU render 失败: %@", String(cString: mpv_error_string(rc)))
            return false
        }

        // mpv 渲染过程中会绑定自己的中间 FBO；读回前必须重新绑回目标 FBO。
        // 这是离屏渲染花屏的根因——之前读的是 mpv 内部 FBO 或默认 framebuffer。
        glBindFramebuffer(GLenum(GL_FRAMEBUFFER), glFBO)
        glBindVertexArray(glVAO)

        // 不翻转，直接读进 mem。bufStride 可能 64 对齐，逐行拷贝对齐到 CGImage 的 bytesPerRow。
        let rowBytes = w * 4
        let dst = mem.assumingMemoryBound(to: UInt8.self)
        if bufStride == rowBytes {
            glReadPixels(0, 0, GLsizei(w), GLsizei(h), GLenum(GL_RGBA),
                         GLenum(GL_UNSIGNED_BYTE), mem)
        } else {
            guard let raw = malloc(rowBytes * h) else { return false }
            defer { free(raw) }
            glReadPixels(0, 0, GLsizei(w), GLsizei(h), GLenum(GL_RGBA),
                         GLenum(GL_UNSIGNED_BYTE), raw)
            let r = raw.assumingMemoryBound(to: UInt8.self)
            for row in 0..<h {
                memcpy(dst + row * bufStride, r + row * rowBytes, rowBytes)
            }
        }
        return true
    }

    /// 原来的软件渲染路径（GPU 不可用时的兜底）
    private func renderSW(_ w: Int, _ h: Int, _ mem: UnsafeMutableRawPointer) -> Bool {
        guard let rctx else { return false }
        // 这几个参数 mpv 要的是「指向值的指针」。用 allocate 显式管好生命周期，
        // 不能靠 &变量 的临时指针——那个在语句结束就失效了，mpv 渲染时会读到野指针。
        let sizePtr = UnsafeMutablePointer<Int32>.allocate(capacity: 2)
        sizePtr[0] = Int32(w)
        sizePtr[1] = Int32(h)
        let stridePtr = UnsafeMutablePointer<Int>.allocate(capacity: 1)
        stridePtr.pointee = bufStride
        let blockPtr = UnsafeMutablePointer<Int32>.allocate(capacity: 1)
        blockPtr.pointee = 0
        defer {
            sizePtr.deallocate()
            stridePtr.deallocate()
            blockPtr.deallocate()
        }

        var params = [
            mpv_render_param(type: MPV_RENDER_PARAM_SW_SIZE,
                             data: UnsafeMutableRawPointer(sizePtr)),
            mpv_render_param(type: MPV_RENDER_PARAM_SW_FORMAT,
                             data: UnsafeMutableRawPointer(Self.swFormat)),
            mpv_render_param(type: MPV_RENDER_PARAM_SW_STRIDE,
                             data: UnsafeMutableRawPointer(stridePtr)),
            // 注意：这个参数要的是缓冲区指针本身（void*），不是 void**。
            // 传成 &buf 会让 mpv 把「指针变量的栈地址」当画布，直接往栈上写。
            mpv_render_param(type: MPV_RENDER_PARAM_SW_POINTER,
                             data: mem),
            mpv_render_param(type: MPV_RENDER_PARAM_BLOCK_FOR_TARGET_TIME,
                             data: UnsafeMutableRawPointer(blockPtr)),
            mpv_render_param(type: MPV_RENDER_PARAM_INVALID, data: nil)
        ]

        let rc = mpv_render_context_render(rctx, &params)
        guard rc >= 0 else {
            NSLog("[mpv] render 失败: %@", String(cString: mpv_error_string(rc)))
            return false
        }
        return true
    }

    private func renderFrame() {
        guard let rctx, playing else { return }
        let scale = window?.backingScaleFactor ?? 2
        var w = Int(bounds.width * scale)
        var h = Int(bounds.height * scale)
        guard w > 8, h > 8 else { return }

        // 上限 1080p：再高的分辨率也不值得每帧多写一倍内存
        let maxW = 1920, maxH = 1080
        if w > maxW || h > maxH {
            let k = min(Double(maxW) / Double(w), Double(maxH) / Double(h))
            w = max(8, Int(Double(w) * k))
            h = max(8, Int(Double(h) * k))
        }

        // 每帧一块新内存：交给 makeImage 后由 releaseData 负责释放，这里不手动 free
        bufStride = ((w * 4) + 63) & ~63
        guard let mem = malloc(bufStride * h) else { return }

        if useGPU {
            if !renderGPU(w, h, mem) { free(mem); return }
        } else {
            if !renderSW(w, h, mem) { free(mem); return }
        }

        guard let img = makeImage(w, h, mem) else { return } // makeImage 失败时 provider 销毁会释放 mem

        present(img)

        let hasContent = frameHasContent(mem, h)
        if hasContent { maybeDumpFrame(w, h, mem: mem) }

        if !gotFirstFrame && hasContent {
            gotFirstFrame = true
            NSLog("[mpv] 首帧完成 %dx%d", w, h)
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.loadTimeout?.cancel()
                self.onFirstFrame?()
            }
        }
    }

    /// 每帧新建 CGImage。旧图像会在 layer 换 contents 后销毁，
    /// releaseData 此时才把像素内存还回去——保证「显示中」的缓冲绝不会被复用。
    private func makeImage(_ w: Int, _ h: Int, _ mem: UnsafeMutableRawPointer) -> CGImage? {
        let bitmapInfo = CGBitmapInfo(
            rawValue: CGImageAlphaInfo.noneSkipLast.rawValue
                | CGBitmapInfo.byteOrder32Big.rawValue)
        guard let provider = CGDataProvider(dataInfo: nil, data: mem,
                                            size: bufStride * h,
                                            // 回调给的是 UnsafeRawPointer，这里明确知道
                                            // 是自己 malloc 的内存，转回可变指针去 free
                                            releaseData: { _, data, _ in
                                                free(UnsafeMutableRawPointer(mutating: data))
                                            })
        else { return nil }
        // mpv 的 "rgb0" 在内存里是 R,G,B,X，对应 32 位大端 + 跳过最后一个分量
        return CGImage(width: w, height: h, bitsPerComponent: 8, bitsPerPixel: 32,
                       bytesPerRow: bufStride, space: CGColorSpaceCreateDeviceRGB(),
                       bitmapInfo: bitmapInfo, provider: provider, decode: nil,
                       shouldInterpolate: true, intent: .defaultIntent)
    }

    /// 采样判断这一帧是不是纯黑。死源失败前 mpv 也会送一帧过来，
    /// 不能拿它当「出画面」，否则网页的「正在连接…」会提前消失。
    private func frameHasContent(_ mem: UnsafeMutableRawPointer, _ h: Int) -> Bool {
        let bytes = mem.assumingMemoryBound(to: UInt8.self)
        var hits = 0
        var i = 0
        while i < bufStride * h {
            if bytes[i] > 12 || bytes[i + 1] > 12 || bytes[i + 2] > 12 {
                hits += 1
                if hits > 8 { return true }
            }
            i += 4000
        }
        return false
    }

    private func present(_ img: CGImage) {
        DispatchQueue.main.async { [weak self] in
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            self?.layer?.contents = img
            CATransaction.commit()
        }
    }

    /// 自检用：把 mpv 真正渲染出来的像素落成 PNG，用来确认「不是黑屏、不是花屏」
    private func maybeDumpFrame(_ w: Int, _ h: Int, mem: UnsafeMutableRawPointer) {
        // 第二帧：播放中切档后再 dump 一次，用来验证运行时 setopt 是否真的影响画面。
        // 用独立的 dumpedFrame2 标记，和首帧互不干扰。
        let elapsed = Date().timeIntervalSince(playStart)
        if let at = ProcessInfo.processInfo.environment["IPTV_HQ_SWITCH_AT"],
           !at.isEmpty, !dumpedFrame2,
           let secs = Double(at), elapsed >= secs,
           let path2 = ProcessInfo.processInfo.environment["IPTV_DUMP_FRAME2"],
           !path2.isEmpty {
            dumpedFrame2 = true
            // 切到 sharp 档（等价于用户点按钮两次）
            applyHQRuntime(mpv!, "sharp")
            dumpPNG(w, h, mem: mem, path: path2, label: "切档后")
        }

        guard !dumpedFrame,
              let path = ProcessInfo.processInfo.environment["IPTV_DUMP_FRAME"],
              !path.isEmpty
        else { return }

        dumpedFrame = true
        dumpPNG(w, h, mem: mem, path: path, label: "首帧")
    }

    private func dumpPNG(_ w: Int, _ h: Int, mem: UnsafeMutableRawPointer,
                         path: String, label: String) {
        guard let provider = CGDataProvider(dataInfo: nil, data: mem, size: bufStride * h,
                                            releaseData: { _, _, _ in }),
              let img = CGImage(width: w, height: h, bitsPerComponent: 8, bitsPerPixel: 32,
                                bytesPerRow: bufStride, space: CGColorSpaceCreateDeviceRGB(),
                                bitmapInfo: CGBitmapInfo(
                                    rawValue: CGImageAlphaInfo.noneSkipLast.rawValue
                                        | CGBitmapInfo.byteOrder32Big.rawValue),
                                provider: provider, decode: nil, shouldInterpolate: true,
                                intent: .defaultIntent),
              let dest = CGImageDestinationCreateWithURL(
                URL(fileURLWithPath: path) as CFURL, "public.png" as CFString, 1, nil)
        else { return }
        CGImageDestinationAddImage(dest, img, nil)
        CGImageDestinationFinalize(dest)
        NSLog("[mpv] 已把%@存到 %@ （%dx%d）", label, path, w, h)
    }
}

#endif
