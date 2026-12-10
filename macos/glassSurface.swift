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

/// Hosts native macOS 26+ Liquid Glass (`NSGlassEffectView`, matching Antinote's
/// `paperOpacity = clear` + `translucentAmount = 0`) with seamless `NSVisualEffectView`
/// fallback on macOS 14-25.
@MainActor
final class GlassSurfaceView: NSView {
    /// Embed all UI subviews (WKWebView, overlays) inside `contentContainer`.
    /// On macOS 26+, this view is assigned directly to `NSGlassEffectView.contentView`
    /// to preserve Apple's guaranteed z-order and optical Liquid Glass refraction.
    let contentContainer = NSView()

    private let tintView = PassThroughLayerView()
    private let topHighlightView = PassThroughLayerView()

    private var liquidGlassView: NSView?
    private var legacyVisualEffectView: NSVisualEffectView?

    private(set) var currentPreset: GlassPreset = .clear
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
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor

        contentContainer.wantsLayer = true
        contentContainer.layer?.backgroundColor = NSColor.clear.cgColor
        contentContainer.translatesAutoresizingMaskIntoConstraints = false

        tintView.wantsLayer = true
        tintView.translatesAutoresizingMaskIntoConstraints = false

        topHighlightView.wantsLayer = true
        topHighlightView.translatesAutoresizingMaskIntoConstraints = false

        if #available(macOS 26.0, *) {
            let glass = NSGlassEffectView(frame: bounds)
            glass.translatesAutoresizingMaskIntoConstraints = false
            glass.cornerRadius = 16
            glass.style = .clear
            glass.tintColor = nil

            let host = NSView(frame: bounds)
            host.wantsLayer = true
            host.layer?.backgroundColor = NSColor.clear.cgColor

            host.addSubview(tintView)
            host.addSubview(contentContainer)
            host.addSubview(topHighlightView)

            NSLayoutConstraint.activate([
                tintView.leadingAnchor.constraint(equalTo: host.leadingAnchor),
                tintView.trailingAnchor.constraint(equalTo: host.trailingAnchor),
                tintView.topAnchor.constraint(equalTo: host.topAnchor),
                tintView.bottomAnchor.constraint(equalTo: host.bottomAnchor),

                contentContainer.leadingAnchor.constraint(equalTo: host.leadingAnchor),
                contentContainer.trailingAnchor.constraint(equalTo: host.trailingAnchor),
                contentContainer.topAnchor.constraint(equalTo: host.topAnchor),
                contentContainer.bottomAnchor.constraint(equalTo: host.bottomAnchor),

                topHighlightView.leadingAnchor.constraint(equalTo: host.leadingAnchor),
                topHighlightView.trailingAnchor.constraint(equalTo: host.trailingAnchor),
                topHighlightView.topAnchor.constraint(equalTo: host.topAnchor),
                topHighlightView.heightAnchor.constraint(equalToConstant: 1),
            ])

            glass.contentView = host
            addSubview(glass)
            NSLayoutConstraint.activate([
                glass.leadingAnchor.constraint(equalTo: leadingAnchor),
                glass.trailingAnchor.constraint(equalTo: trailingAnchor),
                glass.topAnchor.constraint(equalTo: topAnchor),
                glass.bottomAnchor.constraint(equalTo: bottomAnchor),
            ])
            liquidGlassView = glass
        } else {
            let vfx = NSVisualEffectView(frame: bounds)
            vfx.blendingMode = .behindWindow
            vfx.state = .active
            vfx.isEmphasized = false
            vfx.wantsLayer = true
            vfx.translatesAutoresizingMaskIntoConstraints = false
            addSubview(vfx)
            vfx.addSubview(tintView)
            vfx.addSubview(contentContainer)
            vfx.addSubview(topHighlightView)

            NSLayoutConstraint.activate([
                vfx.leadingAnchor.constraint(equalTo: leadingAnchor),
                vfx.trailingAnchor.constraint(equalTo: trailingAnchor),
                vfx.topAnchor.constraint(equalTo: topAnchor),
                vfx.bottomAnchor.constraint(equalTo: bottomAnchor),

                tintView.leadingAnchor.constraint(equalTo: vfx.leadingAnchor),
                tintView.trailingAnchor.constraint(equalTo: vfx.trailingAnchor),
                tintView.topAnchor.constraint(equalTo: vfx.topAnchor),
                tintView.bottomAnchor.constraint(equalTo: vfx.bottomAnchor),

                contentContainer.leadingAnchor.constraint(equalTo: vfx.leadingAnchor),
                contentContainer.trailingAnchor.constraint(equalTo: vfx.trailingAnchor),
                contentContainer.topAnchor.constraint(equalTo: vfx.topAnchor),
                contentContainer.bottomAnchor.constraint(equalTo: vfx.bottomAnchor),

                topHighlightView.leadingAnchor.constraint(equalTo: vfx.leadingAnchor),
                topHighlightView.trailingAnchor.constraint(equalTo: vfx.trailingAnchor),
                topHighlightView.topAnchor.constraint(equalTo: vfx.topAnchor),
                topHighlightView.heightAnchor.constraint(equalToConstant: 1),
            ])
            legacyVisualEffectView = vfx
        }

        apply(preset: currentPreset, theme: currentTheme)
    }

    func apply(preset: GlassPreset, theme: GlassTheme) {
        currentPreset = preset
        currentTheme = theme

        let appearanceName: NSAppearance.Name = (theme == .dark) ? .darkAqua : .aqua
        let targetAppearance = NSAppearance(named: appearanceName)
        appearance = targetAppearance
        window?.appearance = targetAppearance

        let reduceTransparency = NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency

        if #available(macOS 26.0, *), let glass = liquidGlassView as? NSGlassEffectView {
            glass.appearance = targetAppearance
            switch preset {
            case .clear:
                glass.style = .clear
                glass.tintColor = reduceTransparency ? Self.reducedTint(for: theme) : nil
            case .frosted:
                glass.style = .regular
                glass.tintColor = reduceTransparency ? Self.reducedTint(for: theme) : nil
            case .smoke:
                glass.style = .regular
                glass.tintColor = reduceTransparency
                    ? Self.reducedTint(for: theme)
                    : Self.smokeGlassTint(for: theme)
            }
            tintView.layer?.backgroundColor = NSColor.clear.cgColor
            // Liquid Glass supplies its own optical specular rim; keep hairline minimal
            topHighlightView.layer?.backgroundColor = Self.liquidRimColor(for: theme, preset: preset).cgColor
        } else if let vfx = legacyVisualEffectView {
            vfx.blendingMode = .behindWindow
            vfx.state = .active
            vfx.isEmphasized = false
            vfx.appearance = targetAppearance
            vfx.material = Self.legacyMaterial(for: preset)
            tintView.layer?.backgroundColor = Self.legacyTintColor(
                for: preset,
                theme: theme,
                reduceTransparency: reduceTransparency
            ).cgColor
            topHighlightView.layer?.backgroundColor = Self.liquidRimColor(for: theme, preset: preset).cgColor
        }
    }

    var visualEffectStateName: String {
        if #available(macOS 26.0, *), liquidGlassView != nil {
            return "active"
        }
        return (legacyVisualEffectView?.state == .active) ? "active" : "other"
    }

    var visualEffectBlendingModeName: String {
        if #available(macOS 26.0, *), liquidGlassView != nil {
            return "behindWindow"
        }
        return (legacyVisualEffectView?.blendingMode == .behindWindow) ? "behindWindow" : "withinWindow"
    }

    var materialName: String {
        if #available(macOS 26.0, *), liquidGlassView != nil {
            return switch currentPreset {
            case .clear: "liquidGlassClear"
            case .frosted: "liquidGlassRegular"
            case .smoke: "liquidGlassSmoke"
            }
        }
        switch legacyVisualEffectView?.material {
        case .popover: return "popover"
        case .hudWindow: return "hudWindow"
        case .sidebar: return "sidebar"
        case .underWindowBackground: return "underWindowBackground"
        default: return "other"
        }
    }

    private static func reducedTint(for theme: GlassTheme) -> NSColor {
        switch theme {
        case .dark:
            NSColor(srgbRed: 0.04, green: 0.04, blue: 0.05, alpha: 0.92)
        case .light:
            NSColor(srgbRed: 0.96, green: 0.96, blue: 0.97, alpha: 0.94)
        }
    }

    private static func smokeGlassTint(for theme: GlassTheme) -> NSColor {
        switch theme {
        case .dark:
            NSColor(srgbRed: 0.03, green: 0.04, blue: 0.06, alpha: 0.42)
        case .light:
            NSColor(srgbRed: 0.96, green: 0.96, blue: 0.98, alpha: 0.46)
        }
    }

    private static func liquidRimColor(for theme: GlassTheme, preset: GlassPreset) -> NSColor {
        if preset == .clear {
            return switch theme {
            case .dark: NSColor(white: 1.0, alpha: 0.14)
            case .light: NSColor(white: 1.0, alpha: 0.55)
            }
        }
        return switch theme {
        case .dark: NSColor(white: 1.0, alpha: 0.10)
        case .light: NSColor(white: 1.0, alpha: 0.40)
        }
    }

    private static func legacyMaterial(for preset: GlassPreset) -> NSVisualEffectView.Material {
        switch preset {
        case .clear: .popover
        case .frosted: .hudWindow
        case .smoke: .sidebar
        }
    }

    private static func legacyTintColor(
        for preset: GlassPreset,
        theme: GlassTheme,
        reduceTransparency: Bool
    ) -> NSColor {
        if reduceTransparency {
            return reducedTint(for: theme)
        }
        return switch (theme, preset) {
        case (.dark, .clear): NSColor.clear
        case (.dark, .frosted): NSColor(srgbRed: 0.06, green: 0.07, blue: 0.10, alpha: 0.06)
        case (.dark, .smoke): NSColor(srgbRed: 0.05, green: 0.06, blue: 0.09, alpha: 0.24)
        case (.light, .clear): NSColor(white: 1.0, alpha: 0.03)
        case (.light, .frosted): NSColor(white: 1.0, alpha: 0.12)
        case (.light, .smoke): NSColor(srgbRed: 0.96, green: 0.96, blue: 0.97, alpha: 0.28)
        }
    }
}
