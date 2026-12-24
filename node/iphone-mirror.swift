import Foundation
import CoreGraphics
import AppKit
import ApplicationServices
import Vision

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
       let str = String(data: data, encoding: .utf8) {
        print(str)
    } else {
        print("{\"ok\":false,\"error\":\"JSON_SERIALIZE_FAILED\"}")
    }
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

func upscaleIfSmall(_ cgImg: CGImage) -> CGImage {
    if cgImg.width >= 640 { return cgImg }
    let nw = cgImg.width * 2
    let nh = cgImg.height * 2
    guard let cs = CGColorSpace(name: CGColorSpace.sRGB),
          let ctx = CGContext(
            data: nil, width: nw, height: nh,
            bitsPerComponent: 8, bytesPerRow: nw * 4,
            space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
          ) else { return cgImg }
    ctx.interpolationQuality = .high
    ctx.draw(cgImg, in: CGRect(x: 0, y: 0, width: nw, height: nh))
    return ctx.makeImage() ?? cgImg
}

func encodeJpegDataUrl(_ cgImg: CGImage, cropRel: [Double]?, maxWidth: Int = 460) -> String? {
    var target = cgImg
    if let crop = cropRel, crop.count == 4 {
        let w = Double(cgImg.width)
        let h = Double(cgImg.height)
        let l = max(0.0, min(w, crop[0] * w))
        let t = max(0.0, min(h, crop[1] * h))
        let r = max(l + 1, min(w, crop[2] * w))
        let b = max(t + 1, min(h, crop[3] * h))
        if let cropped = cgImg.cropping(to: CGRect(x: l, y: t, width: r - l, height: b - t)) {
            target = cropped
        }
    }
    var outImg = target
    if target.width > maxWidth {
        let scale = Double(maxWidth) / Double(target.width)
        let nw = maxWidth
        let nh = max(1, Int(Double(target.height) * scale))
        if let cs = CGColorSpace(name: CGColorSpace.sRGB),
           let ctx = CGContext(
            data: nil, width: nw, height: nh,
            bitsPerComponent: 8, bytesPerRow: nw * 4,
            space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
           ) {
            ctx.interpolationQuality = .high
            ctx.draw(target, in: CGRect(x: 0, y: 0, width: nw, height: nh))
            if let resized = ctx.makeImage() { outImg = resized }
        }
    }
    let rep = NSBitmapImageRep(cgImage: outImg)
    guard let jpeg = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.78]) else { return nil }
    return "data:image/jpeg;base64," + jpeg.base64EncodedString()
}

func sampleRegionColor(_ cgImg: CGImage, relRect: [Double]) -> [String: Any] {
    let w = Double(cgImg.width)
    let h = Double(cgImg.height)
    let l = max(0, min(cgImg.width - 1, Int(relRect[0] * w)))
    let t = max(0, min(cgImg.height - 1, Int(relRect[1] * h)))
    let r = max(l + 1, min(cgImg.width, Int(relRect[2] * w)))
    let b = max(t + 1, min(cgImg.height, Int(relRect[3] * h)))
    let cw = r - l
    let ch = b - t
    guard let cropped = cgImg.cropping(to: CGRect(x: l, y: t, width: cw, height: ch)),
          let cs = CGColorSpace(name: CGColorSpace.sRGB),
          let ctx = CGContext(
            data: nil, width: cw, height: ch,
            bitsPerComponent: 8, bytesPerRow: cw * 4,
            space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
          ) else {
        return ["ok": false]
    }
    ctx.draw(cropped, in: CGRect(x: 0, y: 0, width: cw, height: ch))
    guard let ptr = ctx.data?.assumingMemoryBound(to: UInt8.self) else { return ["ok": false] }

    let total = cw * ch
    var redPixels = 0
    var sumR = 0.0, sumG = 0.0, sumB = 0.0
    for i in 0..<total {
        let rr = Double(ptr[i * 4])
        let gg = Double(ptr[i * 4 + 1])
        let bb = Double(ptr[i * 4 + 2])
        sumR += rr; sumG += gg; sumB += bb
        // Xiaohongshu active red toggle switch: high R, noticeably lower G & B
        if rr > 175 && (rr - gg) > 65 && (rr - bb) > 55 {
            redPixels += 1
        }
    }
    let ratio = total > 0 ? Double(redPixels) / Double(total) : 0.0
    return [
        "ok": true,
        "redRatio": ratio,
        "isRedOn": ratio > 0.08,
        "meanR": total > 0 ? sumR / Double(total) : 0,
        "meanG": total > 0 ? sumG / Double(total) : 0,
        "meanB": total > 0 ? sumB / Double(total) : 0,
    ]
}

func doCapture(win: MirrorWin, includeShot: Bool, cropRel: [Double]?, sampleRel: [Double]?, maxWidth: Int) {
    let tmpPath = NSTemporaryDirectory() + "xhs_mirror_\(UUID().uuidString).png"
    defer { try? FileManager.default.removeItem(atPath: tmpPath) }

    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    p.arguments = ["-x", "-o", "-l", String(win.wid), tmpPath]
    do {
        try p.run()
        p.waitUntilExit()
    } catch {
        emitJson(["ok": false, "error": "SCREENCAPTURE_FAILED", "message": error.localizedDescription])
        return
    }

    guard p.terminationStatus == 0,
          let nsImg = NSImage(contentsOfFile: tmpPath),
          let cgImg = nsImg.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        emitJson(["ok": false, "error": "CAPTURE_IMAGE_FAILED", "message": "无法截取 iPhone 镜像窗口，请检查系统「屏幕录制」权限。"])
        return
    }

    let ocrImg = upscaleIfSmall(cgImg)
    let req = VNRecognizeTextRequest()
    req.recognitionLevel = .accurate
    req.recognitionLanguages = ["zh-Hans", "en-US"]
    req.usesLanguageCorrection = false
    let handler = VNImageRequestHandler(cgImage: ocrImg, options: [:])
    try? handler.perform([req])

    var lines: [[String: Any]] = []
    for o in req.results ?? [] {
        guard let top = o.topCandidates(1).first else { continue }
        let bb = o.boundingBox
        let relLeft = Double(bb.origin.x)
        let relRight = Double(bb.origin.x + bb.size.width)
        let relTop = Double(1.0 - (bb.origin.y + bb.size.height))
        let relBottom = Double(1.0 - bb.origin.y)
        let relCx = (relLeft + relRight) / 2.0
        let relCy = (relTop + relBottom) / 2.0
        lines.append([
            "text": top.string.trimmingCharacters(in: .whitespacesAndNewlines),
            "confidence": Double(top.confidence),
            "relLeft": relLeft,
            "relTop": relTop,
            "relRight": relRight,
            "relBottom": relBottom,
            "relCx": relCx,
            "relCy": relCy,
            "cx": win.x + relCx * win.w,
            "cy": win.y + relCy * win.h,
        ])
    }
    lines.sort { (($0["relCy"] as? Double) ?? 0) < (($1["relCy"] as? Double) ?? 0) }

    var out: [String: Any] = [
        "ok": true,
        "window": winDict(win),
        "imageWidth": cgImg.width,
        "imageHeight": cgImg.height,
        "lines": lines,
    ]
    if includeShot {
        out["screenshotDataUrl"] = encodeJpegDataUrl(cgImg, cropRel: cropRel, maxWidth: maxWidth) ?? NSNull()
    }
    if let sRel = sampleRel, sRel.count == 4 {
        out["colorSample"] = sampleRegionColor(cgImg, relRect: sRel)
    }
    emitJson(out)
}

func doClick(win: MirrorWin, relX: Double, relY: Double) {
    if !AXIsProcessTrusted() {
        emitJson(["ok": false, "error": "ACCESSIBILITY_DENIED", "message": "缺少 macOS「辅助功能」权限，无法向 iPhone 镜像发送点击。请在 系统设置 → 隐私与安全性 → 辅助功能 中允许 Cindy。"])
        return
    }
    let pt = CGPoint(x: win.x + relX * win.w, y: win.y + relY * win.h)
    let src = CGEventSource(stateID: .hidSystemState)
    CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
    usleep(85_000)
    CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
    usleep(55_000)
    CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left)?.post(tap: .cghidEventTap)
    emitJson(["ok": true, "x": pt.x, "y": pt.y])
}

func doFocus(win: MirrorWin) {
    if let app = NSRunningApplication(processIdentifier: win.pid) {
        app.activate()
    }
    // Gentle click on safe header center so iPhone Mirroring owns scroll focus
    doClick(win: win, relX: 0.5, relY: 0.122)
}

func doScroll(win: MirrorWin, deltaPerStep: Int32, steps: Int) {
    if !AXIsProcessTrusted() {
        emitJson(["ok": false, "error": "ACCESSIBILITY_DENIED", "message": "缺少 macOS「辅助功能」权限，无法滚动 iPhone 镜像。"])
        return
    }
    let src = CGEventSource(stateID: .hidSystemState)
    let center = CGPoint(x: win.x + win.w * 0.5, y: win.y + win.h * 0.55)
    CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: center, mouseButton: .left)?.post(tap: .cghidEventTap)
    usleep(90_000)
    let totalSteps = max(2, min(40, steps))
    for i in 0..<totalSteps {
        if let ev = CGEvent(scrollWheelEvent2Source: src, units: .pixel, wheelCount: 1, wheel1: deltaPerStep, wheel2: 0, wheel3: 0) {
            ev.location = center
            ev.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
            let phase: Int64 = (i == 0) ? 1 : ((i == totalSteps - 1) ? 4 : 2)
            ev.setIntegerValueField(.scrollWheelEventScrollPhase, value: phase)
            ev.setIntegerValueField(.scrollWheelEventPointDeltaAxis1, value: Int64(deltaPerStep))
            ev.post(tap: .cghidEventTap)
        }
        usleep(20_000)
    }
    emitJson(["ok": true, "steps": totalSteps, "deltaPerStep": deltaPerStep])
}

let args = CommandLine.arguments
let cmd = args.count > 1 ? args[1] : "status"

if cmd == "status" {
    let win = findMirrorWindow()
    let ax = AXIsProcessTrusted()
    let pe = CGPreflightPostEventAccess()
    let sc = CGPreflightScreenCaptureAccess()
    let winVal: Any = win != nil ? winDict(win!) : NSNull()
    emitJson([
        "ok": true,
        "platform": "darwin",
        "found": win != nil,
        "windowFound": win != nil,
        "accessibilityGranted": ax && pe,
        "accessibilityTrusted": ax,
        "postEventAccess": pe,
        "screenRecordingGranted": sc,
        "screenCaptureAccess": sc,
        "window": winVal,
    ])
    exit(0)
}

guard let win = findMirrorWindow() else {
    emitJson(["ok": false, "error": "MIRROR_WINDOW_NOT_FOUND", "message": "未找到正在显示的「iPhone 镜像」窗口。请先在 Mac 上打开 iPhone 镜像并进入小红书黑名单页。"])
    exit(0)
}

if cmd == "capture" {
    let includeShot = args.contains("--shot")
    var cropRel: [Double]? = nil
    var sampleRel: [Double]? = nil
    var maxWidth = 460
    for i in 2..<args.count {
        if args[i] == "--crop", i + 1 < args.count {
            let parts = args[i + 1].split(separator: ",").compactMap { Double($0) }
            if parts.count == 4 { cropRel = parts }
        } else if args[i] == "--sample", i + 1 < args.count {
            let parts = args[i + 1].split(separator: ",").compactMap { Double($0) }
            if parts.count == 4 { sampleRel = parts }
        } else if args[i] == "--max-width", i + 1 < args.count, let mw = Int(args[i + 1]) {
            maxWidth = mw
        }
    }
    doCapture(win: win, includeShot: includeShot, cropRel: cropRel, sampleRel: sampleRel, maxWidth: maxWidth)
} else if cmd == "click" {
    let rx = args.count > 2 ? (Double(args[2]) ?? 0.5) : 0.5
    let ry = args.count > 3 ? (Double(args[3]) ?? 0.5) : 0.5
    doClick(win: win, relX: rx, relY: ry)
} else if cmd == "focus" {
    doFocus(win: win)
} else if cmd == "scroll" {
    let delta = args.count > 2 ? (Int32(args[2]) ?? -32) : -32
    let steps = args.count > 3 ? (Int(args[3]) ?? 14) : 14
    doScroll(win: win, deltaPerStep: delta, steps: steps)
} else {
    emitJson(["ok": false, "error": "UNKNOWN_CMD", "message": "Unknown command: \(cmd)"])
}
