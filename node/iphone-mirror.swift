import Foundation
import CoreGraphics
import AppKit
import ApplicationServices
import Vision
import ScreenCaptureKit

// Required by ScreenCaptureKit / CoreGraphics in CLI binaries
let _ = NSApplication.shared
let _ = CGMainDisplayID()

struct MirrorWin {
    let wid: Int
    let pid: Int32
    let owner: String
    let title: String
    let x: Double
    let y: Double
    let w: Double
    let h: Double
}

func emitJson(_ obj: Any) {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
       var str = String(data: data, encoding: .utf8) {
        str = str.replacingOccurrences(of: "\u{2028}", with: "\\u2028")
                 .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        print(str)
        fflush(stdout)
    } else {
        print("{\"ok\":false,\"error\":\"JSON_SERIALIZE_FAILED\"}")
        fflush(stdout)
    }
}

func nowMs() -> Double {
    return Date().timeIntervalSince1970 * 1000.0
}

func findMirrorWindow() -> MirrorWin? {
    let opts = CGWindowListOption(arrayLiteral: .optionOnScreenOnly, .excludeDesktopElements)
    guard let list = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else { return nil }
    var best: MirrorWin? = nil
    var bestArea = 0.0
    for w in list {
        let owner = (w[kCGWindowOwnerName as String] as? String) ?? ""
        let title = (w[kCGWindowName as String] as? String) ?? ""
        let layer = (w[kCGWindowLayer as String] as? Int) ?? -1
        if layer != 0 { continue }
        let isMirror =
            owner.contains("镜像") ||
            owner.localizedCaseInsensitiveContains("Mirroring") ||
            owner.localizedCaseInsensitiveContains("ScreenContinuity") ||
            title.contains("iPhone镜像") ||
            title.localizedCaseInsensitiveContains("iPhone Mirroring")
        if !isMirror { continue }

        let b = (w[kCGWindowBounds as String] as? [String: Any]) ?? [:]
        let x = (b["X"] as? Double) ?? 0
        let y = (b["Y"] as? Double) ?? 0
        let ww = (b["Width"] as? Double) ?? 0
        let hh = (b["Height"] as? Double) ?? 0
        let area = ww * hh
        if area > bestArea {
            bestArea = area
            best = MirrorWin(
                wid: (w[kCGWindowNumber as String] as? Int) ?? 0,
                pid: Int32((w[kCGWindowOwnerPID as String] as? Int) ?? 0),
                owner: owner,
                title: title,
                x: x, y: y, w: ww, h: hh
            )
        }
    }
    return best
}

func winDict(_ w: MirrorWin) -> [String: Any] {
    return [
        "id": w.wid,
        "wid": w.wid,
        "pid": w.pid,
        "owner": w.owner,
        "title": w.title,
        "x": w.x,
        "y": w.y,
        "width": w.w,
        "height": w.h,
    ]
}

// Cached ScreenCaptureKit filter & last captured CGImage for zero-overhead sub-crops and fast polling
final class DaemonState {
    var cachedWid: Int = 0
    var cachedFilterBox: Any? = nil
    var lastImage: CGImage? = nil
    var lastWindow: MirrorWin? = nil
    var lastHash: String = ""
}

let state = DaemonState()

func captureViaScreencaptureCLI(win: MirrorWin) -> CGImage? {
    let tmp = "/tmp/xhs_mirror_\(getpid())_\(Int(Date().timeIntervalSince1970 * 1000)).png"
    defer { try? FileManager.default.removeItem(atPath: tmp) }
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    proc.arguments = ["-x", "-o", "-l", String(win.wid), tmp]
    do {
        try proc.run()
        proc.waitUntilExit()
        if proc.terminationStatus != 0 { return nil }
    } catch { return nil }

    guard let nsImg = NSImage(contentsOfFile: tmp),
          let cg = nsImg.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        return nil
    }
    if cg.width >= 600 { return cg }
    let nw = cg.width * 2
    let nh = cg.height * 2
    guard let cs = CGColorSpace(name: CGColorSpace.sRGB),
          let ctx = CGContext(
            data: nil, width: nw, height: nh,
            bitsPerComponent: 8, bytesPerRow: nw * 4,
            space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
          ) else { return cg }
    ctx.interpolationQuality = .high
    ctx.draw(cg, in: CGRect(x: 0, y: 0, width: nw, height: nh))
    return ctx.makeImage() ?? cg
}

@available(macOS 14.0, *)
func captureViaSCK(win: MirrorWin, scale: Double) -> CGImage? {
    let sem = DispatchSemaphore(value: 0)
    var resultImg: CGImage? = nil

    Task {
        do {
            var filter: SCContentFilter? = (state.cachedWid == win.wid) ? (state.cachedFilterBox as? SCContentFilter) : nil
            if filter == nil {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                if let scWin = content.windows.first(where: { Int($0.windowID) == win.wid }) {
                    filter = SCContentFilter(desktopIndependentWindow: scWin)
                    state.cachedWid = win.wid
                    state.cachedFilterBox = filter
                }
            }
            if let f = filter {
                let cfg = SCStreamConfiguration()
                let s = max(1.0, min(2.0, scale))
                cfg.width = max(320, Int((win.w * s).rounded()))
                cfg.height = max(640, Int((win.h * s).rounded()))
                cfg.scalesToFit = true
                cfg.showsCursor = false
                resultImg = try await SCScreenshotManager.captureImage(contentFilter: f, configuration: cfg)
            }
        } catch {
            // Invalidate cached filter on error so next call re-discovers
            state.cachedWid = 0
            state.cachedFilterBox = nil
        }
        sem.signal()
    }
    _ = sem.wait(timeout: .now() + 4.0)
    return resultImg
}

func captureWindowImage(win: MirrorWin, scale: Double = 2.0) -> (CGImage?, String) {
    if #available(macOS 14.0, *) {
        if let img = captureViaSCK(win: win, scale: scale) {
            return (img, "sck")
        }
    }
    if let img = captureViaScreencaptureCLI(win: win) {
        return (img, "screencapture")
    }
    return (nil, "none")
}

// Fast 16x32 quantized luma hash (ignores top status bar clock & bottom home indicator)
func computeFrameHash(_ cgImg: CGImage) -> String {
    let gw = 16
    let gh = 32
    var bytes = [UInt8](repeating: 0, count: gw * gh)
    guard let cs = CGColorSpace(name: CGColorSpace.linearGray),
          let ctx = CGContext(
            data: &bytes, width: gw, height: gh,
            bitsPerComponent: 8, bytesPerRow: gw,
            space: cs, bitmapInfo: CGImageAlphaInfo.none.rawValue
          ) else { return "" }
    ctx.interpolationQuality = .low
    ctx.draw(cgImg, in: CGRect(x: 0, y: 0, width: gw, height: gh))
    // Rows 4..<30 skip iOS clock/battery bar & home indicator
    var hex = ""
    hex.reserveCapacity(26 * gw)
    let digits: [Character] = Array("0123456789abcdef")
    for r in 4..<30 {
        for c in 0..<gw {
            let bucket = Int(bytes[r * gw + c] >> 4)
            hex.append(digits[bucket])
        }
    }
    return hex
}

func hashDiffRatio(_ a: String, _ b: String) -> Double {
    if a.isEmpty || b.isEmpty || a.count != b.count { return 1.0 }
    let arrA = Array(a.utf8)
    let arrB = Array(b.utf8)
    var diff = 0
    for i in 0..<arrA.count {
        let da = Int(arrA[i])
        let db = Int(arrB[i])
        if abs(da - db) > 1 { diff += 1 }
    }
    return Double(diff) / Double(arrA.count)
}

func runOcr(_ cgImg: CGImage, languageCorrection: Bool = false) -> [[String: Any]] {
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = .accurate
    req.recognitionLanguages = ["zh-Hans", "en-US"]
    req.usesLanguageCorrection = languageCorrection
    let handler = VNImageRequestHandler(cgImage: cgImg, options: [:])
    try? handler.perform([req])
    let obs = req.results ?? []
    var lines: [[String: Any]] = []
    for o in obs {
        guard let cand = o.topCandidates(1).first else { continue }
        let bb = o.boundingBox // Vision: bottom-left origin, normalized [0,1]
        let relLeft = Double(bb.origin.x)
        let relTop = Double(1.0 - bb.origin.y - bb.size.height)
        let relRight = Double(bb.origin.x + bb.size.width)
        let relBottom = Double(1.0 - bb.origin.y)
        lines.append([
            "text": cand.string,
            "confidence": Double(cand.confidence),
            "relLeft": relLeft,
            "relTop": relTop,
            "relRight": relRight,
            "relBottom": relBottom,
            "relCx": (relLeft + relRight) / 2.0,
            "relCy": (relTop + relBottom) / 2.0,
        ])
    }
    lines.sort { a, b in
        let ya = (a["relTop"] as? Double) ?? 0
        let yb = (b["relTop"] as? Double) ?? 0
        if abs(ya - yb) < 0.014 {
            return ((a["relLeft"] as? Double) ?? 0) < ((b["relLeft"] as? Double) ?? 0)
        }
        return ya < yb
    }
    return lines
}

// Sample red-switch pixel ratio in a normalized rect [x1, y1, x2, y2]
func sampleRedSwitch(_ cgImg: CGImage, relRect: [Double]) -> [String: Any] {
    let iw = Double(cgImg.width)
    let ih = Double(cgImg.height)
    let rx1 = max(0, min(iw - 1, floor(relRect[0] * iw)))
    let ry1 = max(0, min(ih - 1, floor(relRect[1] * ih)))
    let rx2 = max(rx1 + 1, min(iw, ceil(relRect[2] * iw)))
    let ry2 = max(ry1 + 1, min(ih, ceil(relRect[3] * ih)))
    let rect = CGRect(x: rx1, y: ry1, width: rx2 - rx1, height: ry2 - ry1)
    guard let cropped = cgImg.cropping(to: rect) else {
        return ["ok": false, "reason": "CROP_FAILED"]
    }
    let cw = cropped.width
    let ch = cropped.height
    var data = [UInt8](repeating: 0, count: cw * ch * 4)
    guard let cs = CGColorSpace(name: CGColorSpace.sRGB),
          let ctx = CGContext(
            data: &data, width: cw, height: ch,
            bitsPerComponent: 8, bytesPerRow: cw * 4,
            space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
          ) else {
        return ["ok": false, "reason": "CTX_FAILED"]
    }
    ctx.draw(cropped, in: CGRect(x: 0, y: 0, width: cw, height: ch))
    let total = cw * ch
    var redPixels = 0
    var sumR = 0, sumG = 0, sumB = 0
    for i in 0..<total {
        let r = Int(data[i * 4])
        let g = Int(data[i * 4 + 1])
        let b = Int(data[i * 4 + 2])
        sumR += r; sumG += g; sumB += b
        if r > 175 && (r - g) > 65 && (r - b) > 55 {
            redPixels += 1
        }
    }
    let ratio = total > 0 ? Double(redPixels) / Double(total) : 0.0
    return [
        "ok": true,
        "redRatio": ratio,
        "isRedOn": ratio > 0.08,
        "avgRgb": [total > 0 ? sumR / total : 0, total > 0 ? sumG / total : 0, total > 0 ? sumB / total : 0],
    ]
}

// Crop, resize, optionally draw a crisp red click-target crosshair marker, and encode JPEG data URL
func encodeJpegDataUrl(
    _ cgImg: CGImage,
    cropRel: [Double]?,
    markerRel: [Double]?,
    maxWidth: Int,
    quality: Double = 0.68
) -> String? {
    let iw = Double(cgImg.width)
    let ih = Double(cgImg.height)

    var target = cgImg
    var originRelX = 0.0
    var originRelY = 0.0
    var spanRelW = 1.0
    var spanRelH = 1.0

    if let cr = cropRel, cr.count == 4 {
        let x1 = max(0, min(iw - 1, floor(cr[0] * iw)))
        let y1 = max(0, min(ih - 1, floor(cr[1] * ih)))
        let x2 = max(x1 + 2, min(iw, ceil(cr[2] * iw)))
        let y2 = max(y1 + 2, min(ih, ceil(cr[3] * ih)))
        if let c = cgImg.cropping(to: CGRect(x: x1, y: y1, width: x2 - x1, height: y2 - y1)) {
            target = c
            originRelX = x1 / iw
            originRelY = y1 / ih
            spanRelW = (x2 - x1) / iw
            spanRelH = (y2 - y1) / ih
        }
    }

    var outW = target.width
    var outH = target.height
    if maxWidth > 0 && outW > maxWidth {
        let scale = Double(maxWidth) / Double(outW)
        outW = maxWidth
        outH = max(1, Int((Double(outH) * scale).rounded()))
    }

    guard let cs = CGColorSpace(name: CGColorSpace.sRGB),
          let ctx = CGContext(
            data: nil, width: outW, height: outH,
            bitsPerComponent: 8, bytesPerRow: outW * 4,
            space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
          ) else { return nil }
    ctx.interpolationQuality = .high
    ctx.draw(target, in: CGRect(x: 0, y: 0, width: outW, height: outH))

    // Draw crisp click-target marker if provided (markerRel is full-screen normalized [rx, ry])
    if let mr = markerRel, mr.count == 2, spanRelW > 0, spanRelH > 0 {
        let localX = (mr[0] - originRelX) / spanRelW
        let localY = (mr[1] - originRelY) / spanRelH
        if localX >= -0.05 && localX <= 1.05 && localY >= -0.05 && localY <= 1.05 {
            let px = localX * Double(outW)
            // CGContext origin is bottom-left; relY is top-down
            let py = (1.0 - localY) * Double(outH)
            let radius = max(11.0, min(20.0, Double(outW) * 0.045))

            // Semi-transparent red fill halo
            ctx.setFillColor(CGColor(red: 0.94, green: 0.16, blue: 0.28, alpha: 0.24))
            ctx.fillEllipse(in: CGRect(x: px - radius, y: py - radius, width: radius * 2, height: radius * 2))

            // White outer ring for contrast on dark/red backgrounds
            ctx.setStrokeColor(CGColor(red: 1, green: 1, blue: 1, alpha: 0.95))
            ctx.setLineWidth(3.5)
            ctx.strokeEllipse(in: CGRect(x: px - radius, y: py - radius, width: radius * 2, height: radius * 2))

            // Red ring + crosshair + center dot
            ctx.setStrokeColor(CGColor(red: 0.94, green: 0.16, blue: 0.28, alpha: 0.98))
            ctx.setLineWidth(2.2)
            ctx.strokeEllipse(in: CGRect(x: px - radius, y: py - radius, width: radius * 2, height: radius * 2))

            let cross = radius + 6.0
            ctx.move(to: CGPoint(x: px - cross, y: py))
            ctx.addLine(to: CGPoint(x: px + cross, y: py))
            ctx.move(to: CGPoint(x: px, y: py - cross))
            ctx.addLine(to: CGPoint(x: px, y: py + cross))
            ctx.strokePath()

            ctx.setFillColor(CGColor(red: 0.94, green: 0.16, blue: 0.28, alpha: 1.0))
            ctx.fillEllipse(in: CGRect(x: px - 3.2, y: py - 3.2, width: 6.4, height: 6.4))
        }
    }

    guard let finalImg = ctx.makeImage() else { return nil }
    let rep = NSBitmapImageRep(cgImage: finalImg)
    guard let jpg = rep.representation(using: .jpeg, properties: [.compressionFactor: NSNumber(value: quality)]) else {
        return nil
    }
    return "data:image/jpeg;base64," + jpg.base64EncodedString()
}

func doStatus() -> [String: Any] {
    let win = findMirrorWindow()
    let ax = AXIsProcessTrusted()
    let pe = CGPreflightPostEventAccess()
    let sc = CGPreflightScreenCaptureAccess()
    let winVal: Any = win != nil ? winDict(win!) : NSNull()
    var sckSupported = false
    if #available(macOS 14.0, *) { sckSupported = true }
    return [
        "ok": true,
        "platform": "darwin",
        "sckSupported": sckSupported,
        "found": win != nil,
        "windowFound": win != nil,
        "accessibilityGranted": ax && pe,
        "accessibilityTrusted": ax,
        "postEventAccess": pe,
        "screenRecordingGranted": sc,
        "screenCaptureAccess": sc,
        "window": winVal,
    ]
}

func doCapture(
    win: MirrorWin,
    runOcrFlag: Bool,
    langCorr: Bool,
    includeShot: Bool,
    cropRel: [Double]?,
    markerRel: [Double]?,
    sampleRel: [Double]?,
    maxWidth: Int,
    quality: Double,
    scale: Double
) -> [String: Any] {
    let t0 = nowMs()
    let (optImg, backend) = captureWindowImage(win: win, scale: scale)
    guard let cgImg = optImg else {
        return ["ok": false, "error": "CAPTURE_FAILED", "message": "无法截取 iPhone 镜像窗口，请确认窗口未最小化并已授予「屏幕录制」权限。"]
    }
    let tCap = nowMs()

    let hash = computeFrameHash(cgImg)
    state.lastImage = cgImg
    state.lastWindow = win
    state.lastHash = hash

    let lines = runOcrFlag ? runOcr(cgImg, languageCorrection: langCorr) : []
    let tOcr = nowMs()

    var out: [String: Any] = [
        "ok": true,
        "backend": backend,
        "window": winDict(win),
        "imageWidth": cgImg.width,
        "imageHeight": cgImg.height,
        "frameHash": hash,
        "captureMs": Int((tCap - t0).rounded()),
        "ocrMs": Int((tOcr - tCap).rounded()),
        "lines": lines,
    ]
    if let sr = sampleRel, sr.count == 4 {
        out["colorSample"] = sampleRedSwitch(cgImg, relRect: sr)
    }
    if includeShot {
        if let url = encodeJpegDataUrl(cgImg, cropRel: cropRel, markerRel: markerRel, maxWidth: maxWidth, quality: quality) {
            out["screenshotDataUrl"] = url
        }
    }
    return out
}

func doCropLast(
    cropRel: [Double]?,
    markerRel: [Double]?,
    sampleRel: [Double]?,
    maxWidth: Int,
    quality: Double
) -> [String: Any] {
    guard let cgImg = state.lastImage else {
        return ["ok": false, "error": "NO_CACHED_FRAME", "message": "暂无缓存帧，请先调用 capture。"]
    }
    var out: [String: Any] = [
        "ok": true,
        "frameHash": state.lastHash,
    ]
    if let sr = sampleRel, sr.count == 4 {
        out["colorSample"] = sampleRedSwitch(cgImg, relRect: sr)
    }
    if let url = encodeJpegDataUrl(cgImg, cropRel: cropRel, markerRel: markerRel, maxWidth: maxWidth, quality: quality) {
        out["screenshotDataUrl"] = url
    }
    return out
}

func doWaitChange(win: MirrorWin, prevHash: String, timeoutMs: Double, pollMs: Double, minDiff: Double) -> [String: Any] {
    let started = nowMs()
    var lastH = prevHash
    var changed = false
    var stableCount = 0

    while nowMs() - started < timeoutMs {
        let (optImg, _) = captureWindowImage(win: win, scale: 1.0)
        if let img = optImg {
            let h = computeFrameHash(img)
            if !changed {
                if hashDiffRatio(prevHash, h) >= minDiff {
                    changed = true
                    lastH = h
                    stableCount = 0
                }
            } else {
                if hashDiffRatio(lastH, h) < 0.025 {
                    stableCount += 1
                    if stableCount >= 1 {
                        return [
                            "ok": true,
                            "changed": true,
                            "elapsedMs": Int((nowMs() - started).rounded()),
                            "frameHash": h,
                        ]
                    }
                } else {
                    lastH = h
                    stableCount = 0
                }
            }
        }
        usleep(useconds_t(max(30.0, pollMs) * 1000.0))
    }
    return [
        "ok": true,
        "changed": changed,
        "elapsedMs": Int((nowMs() - started).rounded()),
        "frameHash": lastH,
    ]
}

func doFocus(win: MirrorWin) -> [String: Any] {
    if let app = NSRunningApplication(processIdentifier: win.pid) {
        app.activate(options: [.activateIgnoringOtherApps])
    }
    usleep(180_000)
    // Click safe neutral bottom-right margin inside window (neither top bezel titlebar nor iOS scrollsToTop!)
    let safePt = CGPoint(x: win.x + win.w * 0.92, y: win.y + win.h * 0.94)
    if let move = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: safePt, mouseButton: .left),
       let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: safePt, mouseButton: .left),
       let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: safePt, mouseButton: .left) {
        move.post(tap: .cghidEventTap)
        usleep(45_000)
        down.post(tap: .cghidEventTap)
        usleep(50_000)
        up.post(tap: .cghidEventTap)
    }
    usleep(180_000)
    return ["ok": true, "window": winDict(win)]
}

func doClick(win: MirrorWin, relX: Double, relY: Double) -> [String: Any] {
    let pt = CGPoint(x: win.x + win.w * relX, y: win.y + win.h * relY)
    guard let move = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left),
          let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left),
          let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left) else {
        return ["ok": false, "error": "CGEVENT_CREATE_FAILED", "message": "无法创建鼠标点击事件，请检查 macOS 辅助功能权限。"]
    }
    move.post(tap: .cghidEventTap)
    usleep(55_000)
    down.post(tap: .cghidEventTap)
    usleep(55_000)
    up.post(tap: .cghidEventTap)
    // Immediately move pointer away from top hover zone so macOS iPhone Mirroring titlebar overlay won't drop down and block top rows
    if relY < 0.28 {
        usleep(35_000)
        let parkPt = CGPoint(x: win.x + win.w * 0.50, y: win.y + win.h * 0.86)
        if let park = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: parkPt, mouseButton: .left) {
            park.post(tap: .cghidEventTap)
        }
    }
    return ["ok": true, "x": pt.x, "y": pt.y, "relX": relX, "relY": relY]
}

func doScroll(win: MirrorWin, deltaPerStep: Int32, steps: Int) -> [String: Any] {
    let pt = CGPoint(x: win.x + win.w * 0.5, y: win.y + win.h * 0.52)
    if let move = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
        move.post(tap: .cghidEventTap)
    }
    usleep(35_000)
    let totalSteps = max(3, min(40, steps))
    for i in 0..<totalSteps {
        guard let ev = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: deltaPerStep, wheel2: 0, wheel3: 0) else {
            continue
        }
        ev.location = pt
        ev.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
        let phase: Int64 = (i == 0) ? 1 : (i == totalSteps - 1 ? 4 : 2)
        ev.setIntegerValueField(.scrollWheelEventScrollPhase, value: phase)
        ev.setIntegerValueField(.scrollWheelEventPointDeltaAxis1, value: Int64(deltaPerStep))
        ev.post(tap: .cghidEventTap)
        usleep(16_000)
    }
    return ["ok": true, "steps": totalSteps, "deltaPerStep": deltaPerStep]
}

func doubleArray(_ v: Any?) -> [Double]? {
    guard let arr = v as? [Any] else { return nil }
    let out = arr.compactMap { ($0 as? NSNumber)?.doubleValue }
    return out.count == arr.count ? out : nil
}

func handleCommand(_ req: [String: Any]) -> [String: Any] {
    let cmd = (req["cmd"] as? String) ?? "status"
    if cmd == "status" {
        return doStatus()
    }
    if cmd == "crop_last" {
        return doCropLast(
            cropRel: doubleArray(req["cropRel"]),
            markerRel: doubleArray(req["markerRel"]),
            sampleRel: doubleArray(req["sampleRel"]),
            maxWidth: (req["maxWidth"] as? NSNumber)?.intValue ?? 380,
            quality: (req["quality"] as? NSNumber)?.doubleValue ?? 0.65
        )
    }
    guard let win = findMirrorWindow() else {
        return [
            "ok": false,
            "error": "MIRROR_WINDOW_NOT_FOUND",
            "message": "未找到正在显示的「iPhone 镜像」窗口。请先在 Mac 上打开 iPhone 镜像并进入小红书黑名单页。",
        ]
    }
    if cmd == "capture" {
        return doCapture(
            win: win,
            runOcrFlag: (req["ocr"] as? Bool) ?? true,
            langCorr: (req["langCorr"] as? Bool) ?? false,
            includeShot: (req["shot"] as? Bool) ?? false,
            cropRel: doubleArray(req["cropRel"]),
            markerRel: doubleArray(req["markerRel"]),
            sampleRel: doubleArray(req["sampleRel"]),
            maxWidth: (req["maxWidth"] as? NSNumber)?.intValue ?? 380,
            quality: (req["quality"] as? NSNumber)?.doubleValue ?? 0.65,
            scale: (req["scale"] as? NSNumber)?.doubleValue ?? 2.0
        )
    }
    if cmd == "wait_change" {
        return doWaitChange(
            win: win,
            prevHash: (req["prevHash"] as? String) ?? state.lastHash,
            timeoutMs: (req["timeoutMs"] as? NSNumber)?.doubleValue ?? 2200.0,
            pollMs: (req["pollMs"] as? NSNumber)?.doubleValue ?? 65.0,
            minDiff: (req["minDiff"] as? NSNumber)?.doubleValue ?? 0.06
        )
    }
    if cmd == "focus" {
        return doFocus(win: win)
    }
    if cmd == "click" {
        let rx = (req["relX"] as? NSNumber)?.doubleValue ?? 0.5
        let ry = (req["relY"] as? NSNumber)?.doubleValue ?? 0.5
        return doClick(win: win, relX: rx, relY: ry)
    }
    if cmd == "scroll" {
        let delta = Int32((req["delta"] as? NSNumber)?.intValue ?? -32)
        let steps = (req["steps"] as? NSNumber)?.intValue ?? 14
        return doScroll(win: win, deltaPerStep: delta, steps: steps)
    }
    return ["ok": false, "error": "UNKNOWN_CMD", "message": "Unknown command: \(cmd)"]
}

let args = CommandLine.arguments
let cmd = args.count > 1 ? args[1] : "status"

if cmd == "daemon" {
    while let line = readLine(strippingNewline: true) {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { continue }
        guard let data = trimmed.data(using: .utf8),
              let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            emitJson(["ok": false, "error": "PARSE_ERROR"])
            continue
        }
        let reqId = obj["id"]
        var res = handleCommand(obj)
        if let id = reqId { res["id"] = id }
        emitJson(res)
    }
    exit(0)
}

// One-shot CLI compatibility mode
var cliReq: [String: Any] = ["cmd": cmd]
if cmd == "capture" {
    cliReq["shot"] = args.contains("--shot")
    for i in 2..<args.count {
        if args[i] == "--crop", i + 1 < args.count {
            let parts = args[i + 1].split(separator: ",").compactMap { Double($0) }
            if parts.count == 4 { cliReq["cropRel"] = parts }
        } else if args[i] == "--marker", i + 1 < args.count {
            let parts = args[i + 1].split(separator: ",").compactMap { Double($0) }
            if parts.count == 2 { cliReq["markerRel"] = parts }
        } else if args[i] == "--sample", i + 1 < args.count {
            let parts = args[i + 1].split(separator: ",").compactMap { Double($0) }
            if parts.count == 4 { cliReq["sampleRel"] = parts }
        } else if args[i] == "--max-width", i + 1 < args.count, let mw = Int(args[i + 1]) {
            cliReq["maxWidth"] = mw
        }
    }
} else if cmd == "click" {
    cliReq["relX"] = args.count > 2 ? (Double(args[2]) ?? 0.5) : 0.5
    cliReq["relY"] = args.count > 3 ? (Double(args[3]) ?? 0.5) : 0.5
} else if cmd == "scroll" {
    cliReq["delta"] = args.count > 2 ? (Int(args[2]) ?? -32) : -32
    cliReq["steps"] = args.count > 3 ? (Int(args[3]) ?? 14) : 14
}

emitJson(handleCommand(cliReq))
