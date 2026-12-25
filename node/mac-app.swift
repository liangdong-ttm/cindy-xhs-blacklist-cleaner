import Foundation
import CoreGraphics
import AppKit
import ApplicationServices
import ScreenCaptureKit
import ImageIO

// Initialize AppKit / CoreGraphics for ScreenCaptureKit in CLI daemon
let _ = NSApplication.shared
let _ = CGMainDisplayID()

struct MacAppWin {
    let wid: CGWindowID
    let pid: pid_t
    let owner: String
    let title: String
    let bundleId: String
    let x: Double
    let y: Double
    let w: Double
    let h: Double
}

final class DaemonState {
    var lastImage: CGImage?
    var lastWid: CGWindowID = 0
    var lastFrame: CGRect = .zero
    var lastHash: String = ""
}

let state = DaemonState()

func nowMs() -> Double {
    return Date().timeIntervalSince1970 * 1000.0
}

func emitJson(_ obj: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
       var str = String(data: data, encoding: .utf8) {
        str = str.replacingOccurrences(of: "\u{2028}", with: "\\u2028")
                 .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        print(str)
        fflush(stdout)
    } else {
        print("{\"ok\":false,\"error\":\"JSON_ENCODE_ERROR\"}")
        fflush(stdout)
    }
}

func findMacXhsWindow() -> MacAppWin? {
    let opts: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let list = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }
    var best: MacAppWin?
    for w in list {
        let layer = (w[kCGWindowLayer as String] as? Int) ?? 0
        if layer != 0 { continue }
        let owner = (w[kCGWindowOwnerName as String] as? String) ?? ""
        let title = (w[kCGWindowName as String] as? String) ?? ""
        let pid = pid_t((w[kCGWindowOwnerPID as String] as? Int32) ?? 0)
        let bid = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier ?? ""

        let isXhs =
            bid == "com.xingin.discover" ||
            bid.lowercased().contains("xingin") ||
            owner.lowercased() == "rednote" ||
            owner == "小红书" ||
            title == "小红书"
        if !isXhs { continue }

        guard let b = w[kCGWindowBounds as String] as? [String: Any] else { continue }
        let bx = (b["X"] as? Double) ?? 0
        let by = (b["Y"] as? Double) ?? 0
        let bw = (b["Width"] as? Double) ?? 0
        let bh = (b["Height"] as? Double) ?? 0
        if bw < 200 || bh < 260 { continue }

        let cand = MacAppWin(
            wid: CGWindowID((w[kCGWindowNumber as String] as? Int) ?? 0),
            pid: pid,
            owner: owner,
            title: title,
            bundleId: bid,
            x: bx, y: by, w: bw, h: bh
        )
        if best == nil || (cand.w * cand.h > best!.w * best!.h) {
            best = cand
        }
    }
    return best
}

func winDict(_ w: MacAppWin) -> [String: Any] {
    return [
        "id": Int(w.wid),
        "wid": Int(w.wid),
        "pid": Int(w.pid),
        "owner": w.owner,
        "title": w.title,
        "bundleId": w.bundleId,
        "x": w.x,
        "y": w.y,
        "width": w.w,
        "height": w.h,
    ]
}

func doStatus() -> [String: Any] {
    let win = findMacXhsWindow()
    let hasScreen = CGPreflightScreenCaptureAccess()
    let hasAx = AXIsProcessTrusted()
    let hasPost = CGPreflightPostEventAccess()
    var sckAvailable = false
    if #available(macOS 14.0, *) { sckAvailable = true }
    var res: [String: Any] = [
        "ok": true,
        "platform": "darwin",
        "found": win != nil,
        "windowFound": win != nil,
        "screenRecordingGranted": hasScreen,
        "accessibilityGranted": hasAx,
        "postEventAccess": hasPost,
        "sckSupported": sckAvailable,
    ]
    if let w = win {
        res["window"] = winDict(w)
    }
    return res
}

func collectAXNodes(_ el: AXUIElement, win: MacAppWin, depth: Int, maxDepth: Int, out: inout [[String: Any]]) {
    if depth > maxDepth || out.count >= 450 { return }
    var roleRef: AnyObject?
    AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &roleRef)
    let role = (roleRef as? String) ?? ""
    if role == "AXMenuBar" || role == "AXMenu" || role == "AXMenuItem" { return }

    var titleRef: AnyObject?
    var valRef: AnyObject?
    var descRef: AnyObject?
    var posRef: AnyObject?
    var sizeRef: AnyObject?
    AXUIElementCopyAttributeValue(el, kAXTitleAttribute as CFString, &titleRef)
    AXUIElementCopyAttributeValue(el, kAXValueAttribute as CFString, &valRef)
    AXUIElementCopyAttributeValue(el, kAXDescriptionAttribute as CFString, &descRef)
    AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posRef)
    AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeRef)

    var pt = CGPoint.zero
    var sz = CGSize.zero
    if let p = posRef { AXValueGetValue(p as! AXValue, .cgPoint, &pt) }
    if let s = sizeRef { AXValueGetValue(s as! AXValue, .cgSize, &sz) }

    let title = (titleRef as? String) ?? ""
    let value: String
    if let s = valRef as? String {
        value = s
    } else if let n = valRef as? NSNumber {
        value = n.stringValue
    } else {
        value = ""
    }
    let desc = (descRef as? String) ?? ""
    let text = !desc.isEmpty ? desc : (!title.isEmpty ? title : value)

    let interesting =
        !text.isEmpty ||
        role == "AXButton" ||
        role == "AXCheckBox" ||
        role == "AXSwitch" ||
        role == "AXHeading"

    if interesting && role != "AXApplication" && role != "AXWindow" && sz.width > 0 && sz.height > 0 {
        let relLeft = (Double(pt.x) - win.x) / max(1.0, win.w)
        let relTop = (Double(pt.y) - win.y) / max(1.0, win.h)
        let relRight = (Double(pt.x + sz.width) - win.x) / max(1.0, win.w)
        let relBottom = (Double(pt.y + sz.height) - win.y) / max(1.0, win.h)
        // Skip elements clearly outside the visible window viewport
        if relBottom >= -0.02 && relTop <= 1.05 && relRight >= -0.02 && relLeft <= 1.05 {
            out.append([
                "role": role,
                "title": title,
                "value": value,
                "desc": desc,
                "text": text,
                "absX": Double(pt.x),
                "absY": Double(pt.y),
                "absW": Double(sz.width),
                "absH": Double(sz.height),
                "absCx": Double(pt.x + sz.width / 2.0),
                "absCy": Double(pt.y + sz.height / 2.0),
                "relLeft": relLeft,
                "relTop": relTop,
                "relRight": relRight,
                "relBottom": relBottom,
                "relCx": (relLeft + relRight) / 2.0,
                "relCy": (relTop + relBottom) / 2.0,
            ])
        }
    }

    var childrenRef: AnyObject?
    if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &childrenRef) == .success,
       let children = childrenRef as? [AXUIElement] {
        for c in children.prefix(160) {
            collectAXNodes(c, win: win, depth: depth + 1, maxDepth: maxDepth, out: &out)
        }
    }
}

func captureWindowImage(win: MacAppWin) -> (CGImage?, String) {
    if #available(macOS 14.0, *) {
        let sem = DispatchSemaphore(value: 0)
        var outImg: CGImage?
        Task {
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                if let scWin = content.windows.first(where: { $0.windowID == win.wid }) {
                    let filter = SCContentFilter(desktopIndependentWindow: scWin)
                    let cfg = SCStreamConfiguration()
                    cfg.width = max(120, Int(scWin.frame.width.rounded()))
                    cfg.height = max(120, Int(scWin.frame.height.rounded()))
                    cfg.scalesToFit = true
                    cfg.showsCursor = false
                    outImg = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
                }
            } catch {
                outImg = nil
            }
            sem.signal()
        }
        _ = sem.wait(timeout: .now() + 2.5)
        if let img = outImg {
            return (img, "sck")
        }
    }
    // Fallback to screencapture -l
    let tmp = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("mac-xhs-\(UUID().uuidString).png")
    defer { try? FileManager.default.removeItem(at: tmp) }
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    proc.arguments = ["-l", String(win.wid), "-x", "-o", tmp.path]
    try? proc.run()
    proc.waitUntilExit()
    if let src = CGImageSourceCreateWithURL(tmp as CFURL, nil),
       let img = CGImageSourceCreateImageAtIndex(src, 0, nil) {
        return (img, "screencapture")
    }
    return (nil, "failed")
}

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

    if let mr = markerRel, mr.count == 2, spanRelW > 0, spanRelH > 0 {
        let localX = (mr[0] - originRelX) / spanRelW
        let localY = (mr[1] - originRelY) / spanRelH
        if localX >= -0.05 && localX <= 1.05 && localY >= -0.05 && localY <= 1.05 {
            let px = localX * Double(outW)
            let py = (1.0 - localY) * Double(outH)
            let radius = max(11.0, min(20.0, Double(outW) * 0.04))

            ctx.setFillColor(CGColor(red: 0.94, green: 0.14, blue: 0.28, alpha: 0.26))
            ctx.fillEllipse(in: CGRect(x: px - radius, y: py - radius, width: radius * 2, height: radius * 2))

            ctx.setStrokeColor(CGColor(red: 1, green: 1, blue: 1, alpha: 0.95))
            ctx.setLineWidth(3.6)
            ctx.strokeEllipse(in: CGRect(x: px - radius, y: py - radius, width: radius * 2, height: radius * 2))

            ctx.setStrokeColor(CGColor(red: 0.94, green: 0.14, blue: 0.28, alpha: 1.0))
            ctx.setLineWidth(2.1)
            ctx.strokeEllipse(in: CGRect(x: px - radius, y: py - radius, width: radius * 2, height: radius * 2))

            let arm = radius * 1.45
            ctx.setStrokeColor(CGColor(red: 0.94, green: 0.14, blue: 0.28, alpha: 0.95))
            ctx.setLineWidth(1.8)
            ctx.move(to: CGPoint(x: px - arm, y: py))
            ctx.addLine(to: CGPoint(x: px + arm, y: py))
            ctx.move(to: CGPoint(x: px, y: py - arm))
            ctx.addLine(to: CGPoint(x: px, y: py + arm))
            ctx.strokePath()

            ctx.setFillColor(CGColor(red: 0.94, green: 0.14, blue: 0.28, alpha: 1.0))
            ctx.fillEllipse(in: CGRect(x: px - 3.2, y: py - 3.2, width: 6.4, height: 6.4))
        }
    }

    guard let outImg = ctx.makeImage() else { return nil }
    let data = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(data as CFMutableData, "public.jpeg" as CFString, 1, nil) else {
        return nil
    }
    CGImageDestinationAddImage(dest, outImg, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
    guard CGImageDestinationFinalize(dest) else { return nil }
    return "data:image/jpeg;base64," + (data as Data).base64EncodedString()
}

func doInspect(
    win: MacAppWin,
    includeShot: Bool,
    cropRel: [Double]?,
    markerRel: [Double]?,
    maxWidth: Int,
    quality: Double
) -> [String: Any] {
    let t0 = nowMs()
    let appEl = AXUIElementCreateApplication(win.pid)
    var nodes: [[String: Any]] = []
    collectAXNodes(appEl, win: win, depth: 0, maxDepth: 14, out: &nodes)
    let tAx = nowMs()

    var backend = "ax"
    var capMs = 0
    var shotUrl: String? = nil

    if includeShot {
        let tCap0 = nowMs()
        let (optImg, bk) = captureWindowImage(win: win)
        capMs = Int((nowMs() - tCap0).rounded())
        backend = "ax+" + bk
        if let cgImg = optImg {
            state.lastImage = cgImg
            state.lastWid = win.wid
            state.lastFrame = CGRect(x: win.x, y: win.y, width: win.w, height: win.h)
            shotUrl = encodeJpegDataUrl(cgImg, cropRel: cropRel, markerRel: markerRel, maxWidth: maxWidth, quality: quality)
        }
    }

    var out: [String: Any] = [
        "ok": true,
        "backend": backend,
        "window": winDict(win),
        "axMs": Int((tAx - t0).rounded()),
        "captureMs": capMs,
        "nodes": nodes,
    ]
    if let u = shotUrl {
        out["screenshotDataUrl"] = u
    }
    return out
}

func doCropLast(cropRel: [Double]?, markerRel: [Double]?, maxWidth: Int, quality: Double) -> [String: Any] {
    guard let cgImg = state.lastImage else {
        return ["ok": false, "error": "NO_CACHED_FRAME", "message": "暂无缓存帧，请先带图截屏。"]
    }
    guard let url = encodeJpegDataUrl(cgImg, cropRel: cropRel, markerRel: markerRel, maxWidth: maxWidth, quality: quality) else {
        return ["ok": false, "error": "ENCODE_FAILED"]
    }
    return ["ok": true, "screenshotDataUrl": url]
}

func raiseWindowToFront(win: MacAppWin) {
    let appEl = AXUIElementCreateApplication(win.pid)
    AXUIElementSetAttributeValue(appEl, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
    var winRef: AnyObject?
    if AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &winRef) == .success, let w = winRef {
        AXUIElementPerformAction(w as! AXUIElement, kAXRaiseAction as CFString)
    } else if AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &winRef) == .success,
              let arr = winRef as? [AXUIElement], let w = arr.first {
        AXUIElementPerformAction(w, kAXRaiseAction as CFString)
    }
    if let app = NSRunningApplication(processIdentifier: win.pid) {
        if #available(macOS 14.0, *) {
            app.activate()
        } else {
            app.activate(options: [.activateIgnoringOtherApps])
        }
    }
}

func doFocus(win: MacAppWin) -> [String: Any] {
    raiseWindowToFront(win: win)
    usleep(260_000)
    // Click safe neutral titlebar center-right to guarantee key window focus without touching iOS content
    let titlePt = CGPoint(x: win.x + win.w * 0.72, y: win.y + 14.0)
    if let mv = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: titlePt, mouseButton: .left),
       let dn = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: titlePt, mouseButton: .left),
       let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: titlePt, mouseButton: .left) {
        mv.post(tap: .cghidEventTap)
        usleep(30_000)
        dn.post(tap: .cghidEventTap)
        usleep(35_000)
        up.post(tap: .cghidEventTap)
    }
    usleep(120_000)
    return ["ok": true, "window": winDict(win)]
}

func doClickAbs(x: Double, y: Double) -> [String: Any] {
    if let win = findMacXhsWindow() {
        raiseWindowToFront(win: win)
        usleep(60_000)
    }
    let pt = CGPoint(x: x, y: y)
    guard let move = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left),
          let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: pt, mouseButton: .left),
          let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: pt, mouseButton: .left) else {
        return ["ok": false, "error": "CGEVENT_CREATE_FAILED", "message": "无法创建鼠标点击事件，请检查 macOS 辅助功能权限。"]
    }
    move.post(tap: .cghidEventTap)
    usleep(45_000)
    down.post(tap: .cghidEventTap)
    usleep(45_000)
    up.post(tap: .cghidEventTap)
    return ["ok": true, "x": x, "y": y]
}

func doScroll(win: MacAppWin, deltaPerStep: Int32, steps: Int) -> [String: Any] {
    raiseWindowToFront(win: win)
    usleep(60_000)
    let pt = CGPoint(x: win.x + win.w * 0.5, y: win.y + win.h * 0.55)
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
            maxWidth: (req["maxWidth"] as? NSNumber)?.intValue ?? 380,
            quality: (req["quality"] as? NSNumber)?.doubleValue ?? 0.68
        )
    }
    guard let win = findMacXhsWindow() else {
        return [
            "ok": false,
            "error": "MAC_XHS_WINDOW_NOT_FOUND",
            "message": "未找到正在运行的 Mac 版小红书窗口。请先在 Mac 上打开小红书 App 并保持窗口可见（勿最小化）。",
        ]
    }
    if cmd == "inspect" {
        return doInspect(
            win: win,
            includeShot: (req["includeShot"] as? Bool) ?? true,
            cropRel: doubleArray(req["cropRel"]),
            markerRel: doubleArray(req["markerRel"]),
            maxWidth: (req["maxWidth"] as? NSNumber)?.intValue ?? 420,
            quality: (req["quality"] as? NSNumber)?.doubleValue ?? 0.68
        )
    }
    if cmd == "focus" {
        return doFocus(win: win)
    }
    if cmd == "click_abs" {
        let x = (req["x"] as? NSNumber)?.doubleValue ?? (win.x + win.w * 0.5)
        let y = (req["y"] as? NSNumber)?.doubleValue ?? (win.y + win.h * 0.5)
        return doClickAbs(x: x, y: y)
    }
    if cmd == "click_rel" {
        let rx = (req["relX"] as? NSNumber)?.doubleValue ?? 0.5
        let ry = (req["relY"] as? NSNumber)?.doubleValue ?? 0.5
        return doClickAbs(x: win.x + win.w * rx, y: win.y + win.h * ry)
    }
    if cmd == "scroll" {
        let delta = Int32((req["delta"] as? NSNumber)?.intValue ?? -36)
        let steps = (req["steps"] as? NSNumber)?.intValue ?? 12
        return doScroll(win: win, deltaPerStep: delta, steps: steps)
    }
    return ["ok": false, "error": "UNKNOWN_CMD", "message": "Unknown command: \(cmd)"]
}

let args = CommandLine.arguments
if args.count >= 2 && args[1] == "daemon" {
    while let line = readLine(strippingNewline: true) {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { continue }
        guard let data = trimmed.data(using: .utf8),
              let req = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            emitJson(["ok": false, "error": "BAD_JSON"])
            continue
        }
        var resp = handleCommand(req)
        if let id = req["id"] { resp["id"] = id }
        emitJson(resp)
    }
    exit(0)
}

let cliCmd = args.count >= 2 ? args[1] : "status"
emitJson(handleCommand(["cmd": cliCmd]))
