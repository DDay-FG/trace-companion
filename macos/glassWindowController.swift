import AppKit
import Foundation
import os
import WebKit

private let bridgeLogger = Logger(subsystem: "dev.tracecompanion.app", category: "glassWindow")

@MainActor
private final class WeakScriptMessageProxy: NSObject, WKScriptMessageHandler {
    weak var target: GlassWindowController?

    init(target: GlassWindowController) {
        self.target = target
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        target?.handleBridgeMessage(message)
    }
}

@MainActor
private final class FallbackDragHeaderView: NSView {
    override func mouseDown(with event: NSEvent) {
        window?.performDrag(with: event)
    }
}

private struct SmokeRect: Encodable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double

    init(_ rect: CGRect) {
        self.x = Double(rect.origin.x.rounded())
        self.y = Double(rect.origin.y.rounded())
        self.width = Double(rect.size.width.rounded())
        self.height = Double(rect.size.height.rounded())
    }
}

private struct SmokeReport: Encodable {
    let ok: Bool
    let url: String
    let pageLoaded: Bool
    let bridgeVerified: Bool
    let windowFrame: SmokeRect
    let wezTermFrame: SmokeRect?
    let glass: GlassState
    let windowOpaque: Bool
    let windowLevel: String
    let visualEffectState: String
    let visualEffectBlendingMode: String
    let visualEffectMaterial: String
    let webViewDrawsBackground: Bool
}

@MainActor
final class GlassWindowController: NSObject, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate {
    static let bridgeHandlerName = "traceGlass"
    private static let pollIntervalSeconds: TimeInterval = 0.45
    private static let retryDelaySeconds: TimeInterval = 0.6
    private static let maxInitialRetries = 12

    let config: LaunchConfig
    let glassWindow: GlassWindow
    private let surfaceView: GlassSurfaceView
    private let webView: WKWebView
    private let userContentController: WKUserContentController
    private let statusOverlayView = NSView()
    private let statusLabel = NSTextField(labelWithString: "")
    private let retryButton = NSButton(title: "Retry", target: nil, action: nil)

    var onStateChange: ((GlassState) -> Void)?

    private var docked: Bool
    private var userPinned: Bool
    private var autoFloatingForFullscreen = false
    private var suppressAutoFloat = false
    private var preset: GlassPreset
    private var theme: GlassTheme
    private var wezTermFound = false
    private var lastWezTermFrame: CGRect?

    private var isApplyingProgrammaticFrame = false
    private var hasCompletedInitialPlacement = false
    private var isUserDraggingOrResizing = false
    private var lastProgrammaticFrame: CGRect?

    private var pollTimer: Timer?
    private var retryTimer: Timer?
    private var smokeTestTimer: Timer?
    private var workspaceObservers: [NSObjectProtocol] = []
    private var appObservers: [NSObjectProtocol] = []

    private var pageLoaded = false
    private var loadRetryCount = 0
    private var smokeReportEmitted = false

    var currentState: GlassState {
        GlassState(
            docked: docked,
            pinned: effectivePinned,
            preset: preset,
            theme: theme,
            wezTermFound: wezTermFound
        )
    }

    private var effectivePinned: Bool {
        userPinned || (autoFloatingForFullscreen && !suppressAutoFloat)
    }

    init(config: LaunchConfig) {
        self.config = config
        self.docked = config.startDocked
        self.userPinned = config.startPinned
        self.preset = config.preset
        self.theme = config.theme

        let initialFrame = CGRect(x: 120, y: 120, width: 540, height: 860)
        let styleMask: NSWindow.StyleMask = [
            .titled,
            .closable,
            .miniaturizable,
            .resizable,
            .fullSizeContentView,
        ]
        self.glassWindow = GlassWindow(
            contentRect: initialFrame,
            styleMask: styleMask,
            backing: .buffered,
            defer: false
        )
        self.surfaceView = GlassSurfaceView(frame: CGRect(origin: .zero, size: initialFrame.size))
        self.userContentController = WKUserContentController()

        let webConfig = WKWebViewConfiguration()
        webConfig.userContentController = userContentController
        webConfig.preferences.isElementFullscreenEnabled = false
        self.webView = WKWebView(frame: .zero, configuration: webConfig)

        super.init()

        configureWindow()
        configureWebView()
        configureStatusOverlay()
        installInitialBridgeScript()
        installObservers()
    }

    func start() {
        performInitialPlacement()
        surfaceView.apply(preset: preset, theme: theme)
        applyWindowLevel()
        installInitialBridgeScript()

        // Surface beside WezTerm without stealing keyboard focus from the active terminal.
        glassWindow.orderFrontRegardless()
        hasCompletedInitialPlacement = true

        loadTargetURL()
        startDockPolling()
        onStateChange?(currentState)

        if let seconds = config.smokeTestSeconds {
            scheduleSmokeTestCompletion(after: seconds)
        }
    }

    func shutdown() {
        cleanupResources()
    }

    private func cleanupResources() {
        pollTimer?.invalidate()
        pollTimer = nil
        retryTimer?.invalidate()
        retryTimer = nil
        smokeTestTimer?.invalidate()
        smokeTestTimer = nil

        for token in workspaceObservers {
            NSWorkspace.shared.notificationCenter.removeObserver(token)
        }
        workspaceObservers.removeAll()

        for token in appObservers {
            NotificationCenter.default.removeObserver(token)
        }
        appObservers.removeAll()

        userContentController.removeScriptMessageHandler(forName: Self.bridgeHandlerName)
    }

    // MARK: - Setup

    private func configureWindow() {
        glassWindow.delegate = self
        glassWindow.title = "Trace Companion"
        glassWindow.titleVisibility = .hidden
        glassWindow.titlebarAppearsTransparent = true
        glassWindow.titlebarSeparatorStyle = .none
        glassWindow.isOpaque = false
        glassWindow.backgroundColor = .clear
        glassWindow.hasShadow = true
        glassWindow.isReleasedWhenClosed = false
        glassWindow.isMovableByWindowBackground = false
        glassWindow.minSize = NSSize(width: 380, height: 420)
        glassWindow.collectionBehavior = [.fullScreenAuxiliary, .managed]
        glassWindow.contentView = surfaceView
    }

    private func configureWebView() {
        let proxy = WeakScriptMessageProxy(target: self)
        userContentController.add(proxy, name: Self.bridgeHandlerName)

        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.setValue(false, forKey: "drawsBackground")
        webView.underPageBackgroundColor = .clear
        webView.allowsBackForwardNavigationGestures = false
        webView.isInspectable = true
        webView.wantsLayer = true
        webView.layer?.backgroundColor = NSColor.clear.cgColor

        surfaceView.contentContainer.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: surfaceView.contentContainer.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: surfaceView.contentContainer.trailingAnchor),
            webView.topAnchor.constraint(equalTo: surfaceView.contentContainer.topAnchor),
            webView.bottomAnchor.constraint(equalTo: surfaceView.contentContainer.bottomAnchor),
        ])
    }

    private func configureStatusOverlay() {
        statusOverlayView.translatesAutoresizingMaskIntoConstraints = false
        statusOverlayView.isHidden = true

        let dragHeader = FallbackDragHeaderView()
        dragHeader.translatesAutoresizingMaskIntoConstraints = false
        statusOverlayView.addSubview(dragHeader)

        statusLabel.translatesAutoresizingMaskIntoConstraints = false
        statusLabel.font = NSFont.systemFont(ofSize: 13, weight: .regular)
        statusLabel.textColor = NSColor.labelColor
        statusLabel.alignment = .center
        statusLabel.lineBreakMode = .byWordWrapping
        statusLabel.maximumNumberOfLines = 4
        statusOverlayView.addSubview(statusLabel)

        retryButton.translatesAutoresizingMaskIntoConstraints = false
        retryButton.bezelStyle = .rounded
        retryButton.target = self
        retryButton.action = #selector(retryConnectionClicked)
        statusOverlayView.addSubview(retryButton)

        surfaceView.contentContainer.addSubview(statusOverlayView)

        NSLayoutConstraint.activate([
            statusOverlayView.leadingAnchor.constraint(equalTo: surfaceView.contentContainer.leadingAnchor),
            statusOverlayView.trailingAnchor.constraint(equalTo: surfaceView.contentContainer.trailingAnchor),
            statusOverlayView.topAnchor.constraint(equalTo: surfaceView.contentContainer.topAnchor),
            statusOverlayView.bottomAnchor.constraint(equalTo: surfaceView.contentContainer.bottomAnchor),

            dragHeader.leadingAnchor.constraint(equalTo: statusOverlayView.leadingAnchor),
            dragHeader.trailingAnchor.constraint(equalTo: statusOverlayView.trailingAnchor),
            dragHeader.topAnchor.constraint(equalTo: statusOverlayView.topAnchor),
            dragHeader.heightAnchor.constraint(equalToConstant: 40),

            statusLabel.centerXAnchor.constraint(equalTo: statusOverlayView.centerXAnchor),
            statusLabel.centerYAnchor.constraint(equalTo: statusOverlayView.centerYAnchor, constant: -14),
            statusLabel.widthAnchor.constraint(lessThanOrEqualTo: statusOverlayView.widthAnchor, constant: -48),

            retryButton.centerXAnchor.constraint(equalTo: statusOverlayView.centerXAnchor),
            retryButton.topAnchor.constraint(equalTo: statusLabel.bottomAnchor, constant: 12),
        ])
    }

    private func installObservers() {
        let workspaceCenter = NSWorkspace.shared.notificationCenter

        let activateObserver = workspaceCenter.addObserver(
            forName: NSWorkspace.didActivateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication
            let name = app?.localizedName ?? ""
            let bundleId = app?.bundleIdentifier ?? ""
            MainActor.assumeIsolated {
                self?.handleApplicationActivated(name: name, bundleIdentifier: bundleId)
            }
        }
        workspaceObservers.append(activateObserver)

        let accessibilityObserver = workspaceCenter.addObserver(
            forName: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.surfaceView.apply(preset: self.preset, theme: self.theme)
            }
        }
        workspaceObservers.append(accessibilityObserver)

        let screenObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.pollWezTerm(forceSnap: false)
            }
        }
        appObservers.append(screenObserver)
    }

    // MARK: - Actions (Menu + JS Bridge)

    func setPreset(_ newPreset: GlassPreset) {
        guard preset != newPreset else {
            pushStateToWebView()
            return
        }
        preset = newPreset
        surfaceView.apply(preset: preset, theme: theme)
        notifyStateChanged()
    }

    func cyclePreset() {
        setPreset(preset.next)
    }

    func setTheme(_ newTheme: GlassTheme) {
        guard theme != newTheme else {
            pushStateToWebView()
            return
        }
        theme = newTheme
        surfaceView.apply(preset: preset, theme: theme)
        notifyStateChanged()
    }

    func togglePin() {
        if effectivePinned {
            userPinned = false
            if autoFloatingForFullscreen {
                suppressAutoFloat = true
            }
        } else {
            userPinned = true
            suppressAutoFloat = false
        }
        applyWindowLevel()
        notifyStateChanged()
    }

    func toggleDock() {
        if docked {
            docked = false
            autoFloatingForFullscreen = false
            suppressAutoFloat = false
            applyWindowLevel()
            notifyStateChanged()
        } else {
            snapToWezTerm()
        }
    }

    func snapToWezTerm() {
        docked = true
        suppressAutoFloat = false
        pollWezTerm(forceSnap: true)
        notifyStateChanged()
    }

    func reloadPage() {
        retryTimer?.invalidate()
        retryTimer = nil
        loadRetryCount = 0
        statusOverlayView.isHidden = true
        installInitialBridgeScript()
        if webView.url != nil {
            webView.reload()
        } else {
            loadTargetURL()
        }
    }

    @objc private func retryConnectionClicked() {
        reloadPage()
    }

    // MARK: - Docking & Companion Surfacing

    private func performInitialPlacement() {
        let screens = WezTermDock.currentScreenMetrics()
        if let wezTermRect = WezTermDock.findLargestWezTermWindow(excludingWindowNumber: glassWindow.windowNumber) {
            wezTermFound = true
            lastWezTermFrame = wezTermRect
            if docked, let screen = WezTermDock.screenContaining(cocoaRect: wezTermRect, screens: screens) {
                let computation = WezTermDock.computeDockedFrame(wezTermRect: wezTermRect, screen: screen)
                autoFloatingForFullscreen = computation.requiresFloating
                applyProgrammaticFrame(computation.frame, display: true)
                return
            }
        } else {
            wezTermFound = false
            lastWezTermFrame = nil
        }

        if let fallbackScreen = activeScreenMetrics(from: screens) {
            let standalone = WezTermDock.defaultStandaloneFrame(for: fallbackScreen)
            applyProgrammaticFrame(standalone, display: true)
        }
    }

    private func activeScreenMetrics(from screens: [ScreenMetrics]) -> ScreenMetrics? {
        if let mainScreen = NSScreen.main {
            return ScreenMetrics(frame: mainScreen.frame, visibleFrame: mainScreen.visibleFrame)
        }
        return screens.first
    }

    private func startDockPolling() {
        pollTimer?.invalidate()
        let timer = Timer.scheduledTimer(
            withTimeInterval: Self.pollIntervalSeconds,
            repeats: true
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.pollWezTerm(forceSnap: false)
            }
        }
        RunLoop.main.add(timer, forMode: .common)
        pollTimer = timer
    }

    private func pollWezTerm(forceSnap: Bool) {
        let foundRect = WezTermDock.findLargestWezTermWindow(excludingWindowNumber: glassWindow.windowNumber)
        let nowFound = (foundRect != nil)
        var stateChanged = (nowFound != wezTermFound)

        wezTermFound = nowFound
        lastWezTermFrame = foundRect

        if docked, !isUserDraggingOrResizing, !glassWindow.inLiveResize, let wezTermRect = foundRect {
            let screens = WezTermDock.currentScreenMetrics()
            if let screen = WezTermDock.screenContaining(cocoaRect: wezTermRect, screens: screens) {
                let computation = WezTermDock.computeDockedFrame(wezTermRect: wezTermRect, screen: screen)

                if autoFloatingForFullscreen != computation.requiresFloating {
                    autoFloatingForFullscreen = computation.requiresFloating
                    if !computation.requiresFloating {
                        suppressAutoFloat = false
                    }
                    applyWindowLevel()
                    stateChanged = true
                }

                if forceSnap || WezTermDock.rectsDiffer(glassWindow.frame, computation.frame) {
                    applyProgrammaticFrame(computation.frame, display: true)
                }
            }
        } else if !nowFound, autoFloatingForFullscreen {
            autoFloatingForFullscreen = false
            suppressAutoFloat = false
            applyWindowLevel()
            stateChanged = true
        }

        if stateChanged {
            notifyStateChanged()
        }
    }

    private func applyProgrammaticFrame(_ frame: CGRect, display: Bool) {
        isApplyingProgrammaticFrame = true
        defer { isApplyingProgrammaticFrame = false }
        lastProgrammaticFrame = frame
        glassWindow.setFrame(frame, display: display, animate: false)
    }

    private func applyWindowLevel() {
        glassWindow.level = effectivePinned ? .floating : .normal
    }

    private func handleApplicationActivated(name: String, bundleIdentifier: String) {
        guard docked else { return }
        let isWezTerm = WezTermDock.isWezTermOwner(name) || WezTermDock.isWezTermOwner(bundleIdentifier)
        guard isWezTerm else { return }

        pollWezTerm(forceSnap: false)
        // Surface beside WezTerm without stealing keyboard focus.
        glassWindow.orderFrontRegardless()
    }

    // MARK: - NSWindowDelegate

    func windowWillClose(_ notification: Notification) {
        cleanupResources()
    }

    func windowWillStartLiveResize(_ notification: Notification) {
        isUserDraggingOrResizing = true
    }

    func windowDidEndLiveResize(_ notification: Notification) {
        isUserDraggingOrResizing = false
        pauseDockAfterManualAdjustmentIfNeeded()
    }

    func windowDidMove(_ notification: Notification) {
        pauseDockAfterManualAdjustmentIfNeeded()
    }

    func windowDidResize(_ notification: Notification) {
        pauseDockAfterManualAdjustmentIfNeeded()
    }

    private func pauseDockAfterManualAdjustmentIfNeeded() {
        guard hasCompletedInitialPlacement, !isApplyingProgrammaticFrame, docked else {
            return
        }
        if let expected = lastProgrammaticFrame,
           !WezTermDock.rectsDiffer(glassWindow.frame, expected, tolerance: 3.0) {
            return
        }

        docked = false
        autoFloatingForFullscreen = false
        suppressAutoFloat = false
        applyWindowLevel()
        notifyStateChanged()
    }

    // MARK: - JS Bridge

    private func installInitialBridgeScript() {
        let stateJSON = currentState.toJSONString()
        let source = "window.__traceGlass = \(stateJSON);"
        let script = WKUserScript(
            source: source,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        userContentController.removeAllUserScripts()
        userContentController.addUserScript(script)
    }

    private func notifyStateChanged() {
        installInitialBridgeScript()
        pushStateToWebView()
        onStateChange?(currentState)
    }

    private func pushStateToWebView() {
        let stateJSON = currentState.toJSONString()
        let js = """
        window.__traceGlass = \(stateJSON);
        window.dispatchEvent(new CustomEvent("trace-glass-state", { detail: \(stateJSON) }));
        """
        webView.evaluateJavaScript(js) { _, error in
            if let error {
                bridgeLogger.debug("Bridge state dispatch deferred: \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    func handleBridgeMessage(_ message: WKScriptMessage) {
        guard message.name == Self.bridgeHandlerName,
              let payload = message.body as? [String: Any],
              let action = payload["action"] as? String else {
            return
        }

        switch action {
        case "setPreset":
            if let rawPreset = payload["preset"] as? String,
               let parsed = GlassPreset(rawValue: rawPreset.lowercased()) {
                setPreset(parsed)
            }
        case "cyclePreset":
            cyclePreset()
        case "setTheme":
            if let rawTheme = payload["theme"] as? String,
               let parsed = GlassTheme(rawValue: rawTheme.lowercased()) {
                setTheme(parsed)
            }
        case "toggleDock":
            toggleDock()
        case "snapToWezTerm":
            snapToWezTerm()
        case "togglePin":
            togglePin()
        case "startWindowDrag":
            isUserDraggingOrResizing = true
            let started = glassWindow.startInteractiveDrag()
            isUserDraggingOrResizing = false
            if started {
                pauseDockAfterManualAdjustmentIfNeeded()
            }
        case "getState":
            pushStateToWebView()
        default:
            bridgeLogger.debug("Ignoring unknown traceGlass action: \(action, privacy: .public)")
        }
    }

    // MARK: - WebKit Navigation & UI Delegate

    private func loadTargetURL() {
        let request = URLRequest(
            url: config.targetURL,
            cachePolicy: .reloadIgnoringLocalCacheData,
            timeoutInterval: 15
        )
        webView.load(request)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        pageLoaded = true
        loadRetryCount = 0
        retryTimer?.invalidate()
        retryTimer = nil
        statusOverlayView.isHidden = true
        pushStateToWebView()
    }

    func webView(
        _ webView: WKWebView,
        didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: Error
    ) {
        handleLoadFailure(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        handleLoadFailure(error)
    }

    private func handleLoadFailure(_ error: Error) {
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled {
            return
        }

        loadRetryCount += 1
        if loadRetryCount <= Self.maxInitialRetries {
            if loadRetryCount >= 3 {
                statusLabel.stringValue = "Waiting for Trace Companion on \(config.targetURL.absoluteString)"
                statusOverlayView.isHidden = false
            }
            retryTimer?.invalidate()
            retryTimer = Timer.scheduledTimer(
                withTimeInterval: Self.retryDelaySeconds,
                repeats: false
            ) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.loadTargetURL()
                }
            }
        } else {
            statusLabel.stringValue = "Could not connect to \(config.targetURL.absoluteString)\n\(error.localizedDescription)"
            statusOverlayView.isHidden = false
        }
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }

        if isAllowedInAppURL(url) {
            decisionHandler(.allow)
            return
        }

        if navigationAction.navigationType == .linkActivated {
            NSWorkspace.shared.open(url)
            decisionHandler(.cancel)
            return
        }

        decisionHandler(.cancel)
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url, !isAllowedInAppURL(url) {
            NSWorkspace.shared.open(url)
        }
        return nil
    }

    private func isAllowedInAppURL(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased() else { return false }
        if scheme == "about" || scheme == "data" || scheme == "blob" {
            return true
        }
        guard scheme == "http" || scheme == "https" else {
            return false
        }
        let host = url.host?.lowercased() ?? ""
        if host == "127.0.0.1" || host == "localhost" || host == "::1" {
            return true
        }
        if let overrideHost = config.urlOverride?.host?.lowercased(), host == overrideHost {
            return true
        }
        return false
    }

    // MARK: - Smoke Test

    private func scheduleSmokeTestCompletion(after seconds: Double) {
        smokeTestTimer?.invalidate()
        smokeTestTimer = Timer.scheduledTimer(
            withTimeInterval: seconds,
            repeats: false
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.finishSmokeTest()
            }
        }
    }

    private func finishSmokeTest() {
        guard !smokeReportEmitted else { return }

        if pageLoaded {
            let checkJS = "Boolean(window.__traceGlass && window.__traceGlass.native === true)"
            webView.evaluateJavaScript(checkJS) { [weak self] result, _ in
                let verified = (result as? Bool) ?? false
                MainActor.assumeIsolated {
                    self?.emitSmokeReportAndQuit(bridgeVerified: verified)
                }
            }
            // Fallback guard so termination never hangs if JavaScript evaluation stalls.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
                MainActor.assumeIsolated {
                    self?.emitSmokeReportAndQuit(bridgeVerified: false)
                }
            }
        } else {
            emitSmokeReportAndQuit(bridgeVerified: false)
        }
    }

    private func emitSmokeReportAndQuit(bridgeVerified: Bool) {
        guard !smokeReportEmitted else { return }
        smokeReportEmitted = true

        let drawsBg = (webView.value(forKey: "drawsBackground") as? Bool) ?? true
        let report = SmokeReport(
            ok: true,
            url: config.targetURL.absoluteString,
            pageLoaded: pageLoaded,
            bridgeVerified: bridgeVerified,
            windowFrame: SmokeRect(glassWindow.frame),
            wezTermFrame: lastWezTermFrame.map(SmokeRect.init),
            glass: currentState,
            windowOpaque: glassWindow.isOpaque,
            windowLevel: (glassWindow.level == .floating) ? "floating" : "normal",
            visualEffectState: surfaceView.visualEffectStateName,
            visualEffectBlendingMode: surfaceView.visualEffectBlendingModeName,
            visualEffectMaterial: surfaceView.materialName,
            webViewDrawsBackground: drawsBg
        )

        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        if let data = try? encoder.encode(report), let line = String(data: data, encoding: .utf8) {
            FileHandle.standardOutput.write(Data((line + "\n").utf8))
            fflush(stdout)
        }

        NSApp.terminate(nil)
    }
}
