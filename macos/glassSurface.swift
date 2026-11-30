import AppKit

@MainActor
final class GlassWindow: NSWindow {
    private(set) var lastLeftMouseDownEvent: NSEvent?

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }

    override func sendEvent(_ event: NSEvent) {
        switch event.type {
        case .leftMouseDown:
            lastLeftMouseDownEvent = event
        case .leftMouseUp:
            lastLeftMouseDownEvent = nil
        default:
            break
        }
        super.sendEvent(event)
    }

    func startInteractiveDrag() -> Bool {
        if let current = NSApp.currentEvent,
           current.type == .leftMouseDown || current.type == .leftMouseDragged {
            performDrag(with: current)
            return true
        }
        guard (NSEvent.pressedMouseButtons & 1) != 0,
              let dragEvent = lastLeftMouseDownEvent else {
            return false
        }
        performDrag(with: dragEvent)
        return true
    }
}

@MainActor
private final class PassThroughLayerView: NSView {
    override func hitTest(_ point: NSPoint) -> NSView? {
        nil
    }
}

@MainActor
final class GlassSurfaceView: NSVisualEffectView {
    private let tintView = PassThroughLayerView()
    private let topHighlightView = PassThroughLayerView()

    private(set) var currentPreset: GlassPreset = .frosted
    private(set) var currentTheme: GlassTheme = .dark

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        configure()
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        configure()
    }

    private func configure() {
        blendingMode = .behindWindow
        state = .active
        isEmphasized = false
        wantsLayer = true

        tintView.wantsLayer = true
        tintView.translatesAutoresizingMaskIntoConstraints = false
        addSubview(tintView)

        topHighlightView.wantsLayer = true
        topHighlightView.translatesAutoresizingMaskIntoConstraints = false
        addSubview(topHighlightView)

        NSLayoutConstraint.activate([
            tintView.leadingAnchor.constraint(equalTo: leadingAnchor),
            tintView.trailingAnchor.constraint(equalTo: trailingAnchor),
            tintView.topAnchor.constraint(equalTo: topAnchor),
            tintView.bottomAnchor.constraint(equalTo: bottomAnchor),

            topHighlightView.leadingAnchor.constraint(equalTo: leadingAnchor),
            topHighlightView.trailingAnchor.constraint(equalTo: trailingAnchor),
            topHighlightView.topAnchor.constraint(equalTo: topAnchor),
            topHighlightView.heightAnchor.constraint(equalToConstant: 1),
        ])

        apply(preset: currentPreset, theme: currentTheme)
    }

    func apply(preset: GlassPreset, theme: GlassTheme) {
        currentPreset = preset
        currentTheme = theme

        // Always keep behind-window active state so glass never turns opaque gray
        // when WezTerm holds keyboard focus.
        blendingMode = .behindWindow
        state = .active
        isEmphasized = false

        let appearanceName: NSAppearance.Name = (theme == .dark) ? .darkAqua : .aqua
        let targetAppearance = NSAppearance(named: appearanceName)
        appearance = targetAppearance
        window?.appearance = targetAppearance

        material = Self.visualEffectMaterial(for: preset)

        let reduceTransparency = NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
        tintView.layer?.backgroundColor = Self.tintColor(
            for: preset,
            theme: theme,
            reduceTransparency: reduceTransparency
        ).cgColor

        topHighlightView.layer?.backgroundColor = Self.topEdgeHighlightColor(for: theme).cgColor
    }

    var materialName: String {
        switch material {
        case .popover: "popover"
        case .hudWindow: "hudWindow"
        case .sidebar: "sidebar"
        case .underWindowBackground: "underWindowBackground"
        default: "other"
        }
    }

    private static func visualEffectMaterial(for preset: GlassPreset) -> NSVisualEffectView.Material {
        switch preset {
        case .clear:
            .popover
        case .frosted:
            .hudWindow
        case .smoke:
            .sidebar
        }
    }

    private static func tintColor(
        for preset: GlassPreset,
        theme: GlassTheme,
        reduceTransparency: Bool
    ) -> NSColor {
        if reduceTransparency {
            return switch theme {
            case .dark:
                NSColor(srgbRed: 0.06, green: 0.07, blue: 0.09, alpha: 0.88)
            case .light:
                NSColor(srgbRed: 0.96, green: 0.96, blue: 0.97, alpha: 0.90)
            }
        }

        switch (theme, preset) {
        case (.dark, .clear):
            return NSColor(white: 1.0, alpha: 0.02)
        case (.dark, .frosted):
            return NSColor(srgbRed: 0.07, green: 0.08, blue: 0.11, alpha: 0.06)
        case (.dark, .smoke):
            return NSColor(srgbRed: 0.05, green: 0.06, blue: 0.09, alpha: 0.24)
        case (.light, .clear):
            return NSColor(white: 1.0, alpha: 0.06)
        case (.light, .frosted):
            return NSColor(white: 1.0, alpha: 0.12)
        case (.light, .smoke):
            return NSColor(srgbRed: 0.96, green: 0.96, blue: 0.97, alpha: 0.28)
        }
    }

    private static func topEdgeHighlightColor(for theme: GlassTheme) -> NSColor {
        switch theme {
        case .dark:
            NSColor(white: 1.0, alpha: 0.12)
        case .light:
            NSColor(white: 1.0, alpha: 0.45)
        }
    }
}
