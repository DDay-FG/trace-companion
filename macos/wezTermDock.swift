import AppKit
import CoreGraphics

struct ScreenMetrics: Equatable, Sendable {
    let frame: CGRect
    let visibleFrame: CGRect
}

struct DockComputation: Equatable, Sendable {
    let frame: CGRect
    let requiresFloating: Bool
    let wezTermFrame: CGRect
}

enum WezTermDock {
    static let gapPoints: CGFloat = 8
    static let minSideWidth: CGFloat = 420
    static let maxSideWidthRatio: CGFloat = 0.44
    static let fullscreenRemainingThreshold: CGFloat = 380
    static let fullscreenOverlayRatio: CGFloat = 0.36
    static let fullscreenOverlayMinWidth: CGFloat = 440
    static let fullscreenOverlayMaxWidth: CGFloat = 580
    static let minWindowHeight: CGFloat = 420
    static let minTargetWindowDimension: CGFloat = 200
    static let moveTolerancePoints: CGFloat = 2

    /// Converts a CoreGraphics global display rect (top-left origin on the primary display,
    /// Y increasing downward) into a Cocoa screen rect (bottom-left origin on the primary
    /// display, Y increasing upward). Holds across all multi-monitor arrangements.
    static func cgToCocoaRect(_ cgRect: CGRect, primaryDisplayHeight: CGFloat) -> CGRect {
        let cocoaY = primaryDisplayHeight - (cgRect.origin.y + cgRect.size.height)
        return CGRect(
            x: cgRect.origin.x,
            y: cocoaY,
            width: cgRect.size.width,
            height: cgRect.size.height
        )
    }

    static func primaryDisplayHeight() -> CGFloat {
        let mainBounds = CGDisplayBounds(CGMainDisplayID())
        if mainBounds.height > 0 {
            return mainBounds.height
        }
        return NSScreen.screens.first?.frame.height ?? 900
    }

    static func currentScreenMetrics() -> [ScreenMetrics] {
        NSScreen.screens.map { screen in
            ScreenMetrics(frame: screen.frame, visibleFrame: screen.visibleFrame)
        }
    }

    /// Queries live on-screen windows via CoreGraphics without requiring Accessibility access
    /// and returns the Cocoa frame of the largest visible WezTerm window, if present.
    static func findLargestWezTermWindow(excludingWindowNumber: Int? = nil) -> CGRect? {
        let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
        guard let windowList = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
            return nil
        }

        let primaryHeight = primaryDisplayHeight()
        var bestRect: CGRect?
        var bestArea: CGFloat = 0

        for entry in windowList {
            guard let owner = entry[kCGWindowOwnerName as String] as? String,
                  isWezTermOwner(owner) else {
                continue
            }

            if let excludingWindowNumber,
               let windowNumber = entry[kCGWindowNumber as String] as? Int,
               windowNumber == excludingWindowNumber {
                continue
            }

            let layer = (entry[kCGWindowLayer as String] as? Int) ?? 0
            guard layer == 0 else { continue }

            let alpha = (entry[kCGWindowAlpha as String] as? Double) ?? 1.0
            guard alpha > 0.01 else { continue }

            if let isOnscreen = entry[kCGWindowIsOnscreen as String] as? Bool, !isOnscreen {
                continue
            }

            guard let boundsDict = entry[kCGWindowBounds as String] as? NSDictionary,
                  let cgRect = CGRect(dictionaryRepresentation: boundsDict),
                  cgRect.width >= minTargetWindowDimension,
                  cgRect.height >= minTargetWindowDimension else {
                continue
            }

            let area = cgRect.width * cgRect.height
            if area > bestArea {
                bestArea = area
                bestRect = cgToCocoaRect(cgRect, primaryDisplayHeight: primaryHeight)
            }
        }

        return bestRect
    }

    static func isWezTermOwner(_ ownerName: String) -> Bool {
        let lower = ownerName.lowercased()
        return lower.contains("wezterm")
    }

    static func screenContaining(cocoaRect: CGRect, screens: [ScreenMetrics]) -> ScreenMetrics? {
        guard !screens.isEmpty else { return nil }

        var bestScreen: ScreenMetrics?
        var bestOverlap: CGFloat = 0

        for screen in screens {
            let overlap = screen.frame.intersection(cocoaRect)
            if !overlap.isNull && !overlap.isEmpty {
                let area = overlap.width * overlap.height
                if area > bestOverlap {
                    bestOverlap = area
                    bestScreen = screen
                }
            }
        }

        if let bestScreen {
            return bestScreen
        }

        let center = CGPoint(x: cocoaRect.midX, y: cocoaRect.midY)
        return screens.first(where: { $0.frame.contains(center) }) ?? screens.first
    }

    static func computeDockedFrame(wezTermRect: CGRect, screen: ScreenMetrics) -> DockComputation {
        let visible = screen.visibleFrame

        let clampedHeight = min(max(wezTermRect.height, minWindowHeight), visible.height)
        let alignedTop = min(wezTermRect.maxY, visible.maxY)
        let originY = max(visible.minY, alignedTop - clampedHeight)

        let sideStartX = wezTermRect.maxX + gapPoints
        let remainingWidth = visible.maxX - sideStartX

        if remainingWidth < fullscreenRemainingThreshold {
            let rawOverlayWidth = (visible.width * fullscreenOverlayRatio).rounded()
            let clampedOverlayWidth = min(
                visible.width,
                min(max(rawOverlayWidth, fullscreenOverlayMinWidth), fullscreenOverlayMaxWidth)
            )
            let originX = max(visible.minX, visible.maxX - clampedOverlayWidth)
            let frame = CGRect(
                x: originX.rounded(),
                y: originY.rounded(),
                width: clampedOverlayWidth.rounded(),
                height: clampedHeight.rounded()
            )
            return DockComputation(
                frame: frame,
                requiresFloating: true,
                wezTermFrame: wezTermRect
            )
        }

        let maxSideWidth = max(minSideWidth, (visible.width * maxSideWidthRatio).rounded(.down))
        let desiredWidth = min(visible.width, min(max(remainingWidth, minSideWidth), maxSideWidth))
        var originX = sideStartX
        if originX + desiredWidth > visible.maxX {
            originX = max(visible.minX, visible.maxX - desiredWidth)
        }

        let frame = CGRect(
            x: originX.rounded(),
            y: originY.rounded(),
            width: desiredWidth.rounded(),
            height: clampedHeight.rounded()
        )
        return DockComputation(
            frame: frame,
            requiresFloating: false,
            wezTermFrame: wezTermRect
        )
    }

    static func defaultStandaloneFrame(for screen: ScreenMetrics) -> CGRect {
        let visible = screen.visibleFrame
        let inset: CGFloat = 12
        let width = min(max((visible.width * 0.36).rounded(), 480), min(620, visible.width - inset * 2))
        let height = max(minWindowHeight, visible.height - inset * 2)
        let originX = max(visible.minX + inset, visible.maxX - width - inset)
        let originY = visible.minY + inset
        return CGRect(x: originX.rounded(), y: originY.rounded(), width: width.rounded(), height: height.rounded())
    }

    static func rectsDiffer(_ lhs: CGRect, _ rhs: CGRect, tolerance: CGFloat = moveTolerancePoints) -> Bool {
        abs(lhs.origin.x - rhs.origin.x) > tolerance
            || abs(lhs.origin.y - rhs.origin.y) > tolerance
            || abs(lhs.size.width - rhs.size.width) > tolerance
            || abs(lhs.size.height - rhs.size.height) > tolerance
    }
}
