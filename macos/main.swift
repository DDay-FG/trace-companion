import AppKit
import Darwin
import Foundation

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private let config: LaunchConfig
    private var windowController: GlassWindowController?
    private var togglePinMenuItem: NSMenuItem?
    private var presetMenuItems: [GlassPreset: NSMenuItem] = [:]
    private var signalSources: [DispatchSourceSignal] = []

    init(config: LaunchConfig) {
        self.config = config
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        installMenuBar()
        installSignalHandlers()

        let controller = GlassWindowController(config: config)
        controller.onStateChange = { [weak self] state in
            self?.syncMenuState(state)
        }
        windowController = controller
        controller.start()
    }

    func applicationWillTerminate(_ notification: Notification) {
        windowController?.shutdown()
        for source in signalSources {
            source.cancel()
        }
        signalSources.removeAll()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag {
            windowController?.glassWindow.makeKeyAndOrderFront(nil)
        }
        return true
    }

    // MARK: - Menu Bar

    private func installMenuBar() {
        let mainMenu = NSMenu()

        // App Menu
        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu(title: "Trace Companion")
        appMenu.addItem(
            withTitle: "About Trace Companion",
            action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)),
            keyEquivalent: ""
        )
        appMenu.addItem(.separator())

        let hideItem = NSMenuItem(
            title: "Hide Trace Companion",
            action: #selector(NSApplication.hide(_:)),
            keyEquivalent: "h"
        )
        appMenu.addItem(hideItem)

        let hideOthersItem = NSMenuItem(
            title: "Hide Others",
            action: #selector(NSApplication.hideOtherApplications(_:)),
            keyEquivalent: "h"
        )
        hideOthersItem.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(hideOthersItem)

        appMenu.addItem(
            withTitle: "Show All",
            action: #selector(NSApplication.unhideAllApplications(_:)),
            keyEquivalent: ""
        )
        appMenu.addItem(.separator())

        let quitItem = NSMenuItem(
            title: "Quit Trace Companion",
            action: #selector(NSApplication.terminate(_:)),
            keyEquivalent: "q"
        )
        appMenu.addItem(quitItem)
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        // Edit Menu (enables standard copy, paste, select all, undo, redo in WKWebView)
        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "Edit")
        editMenu.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        let redoItem = NSMenuItem(title: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
        redoItem.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(redoItem)
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        // View Menu
        let viewMenuItem = NSMenuItem()
        let viewMenu = NSMenu(title: "View")

        let snapItem = NSMenuItem(
            title: "Snap to WezTerm",
            action: #selector(snapToWezTermAction),
            keyEquivalent: "d"
        )
        snapItem.keyEquivalentModifierMask = [.command, .shift]
        snapItem.target = self
        viewMenu.addItem(snapItem)

        let pinItem = NSMenuItem(
            title: "Toggle Pin",
            action: #selector(togglePinAction),
            keyEquivalent: "p"
        )
        pinItem.keyEquivalentModifierMask = [.command, .shift]
        pinItem.target = self
        togglePinMenuItem = pinItem
        viewMenu.addItem(pinItem)

        let cyclePresetItem = NSMenuItem(
            title: "Cycle Glass Preset",
            action: #selector(cycleGlassPresetAction),
            keyEquivalent: "g"
        )
        cyclePresetItem.keyEquivalentModifierMask = [.command, .shift]
        cyclePresetItem.target = self
        viewMenu.addItem(cyclePresetItem)

        let presetSubmenuItem = NSMenuItem(title: "Glass Preset", action: nil, keyEquivalent: "")
        let presetSubmenu = NSMenu(title: "Glass Preset")
        for preset in GlassPreset.allCases {
            let item = NSMenuItem(
                title: preset.displayName,
                action: #selector(selectGlassPresetAction(_:)),
                keyEquivalent: ""
            )
            item.target = self
            item.representedObject = preset.rawValue
            presetSubmenu.addItem(item)
            presetMenuItems[preset] = item
        }
        presetSubmenuItem.submenu = presetSubmenu
        viewMenu.addItem(presetSubmenuItem)

        viewMenu.addItem(.separator())

        let reloadItem = NSMenuItem(
            title: "Reload",
            action: #selector(reloadAction),
            keyEquivalent: "r"
        )
        reloadItem.target = self
        viewMenu.addItem(reloadItem)

        viewMenuItem.submenu = viewMenu
        mainMenu.addItem(viewMenuItem)

        NSApp.mainMenu = mainMenu
    }

    private func syncMenuState(_ state: GlassState) {
        togglePinMenuItem?.state = state.pinned ? .on : .off
        for (preset, item) in presetMenuItems {
            item.state = (preset.rawValue == state.preset) ? .on : .off
        }
    }

    private func installSignalHandlers() {
        for sig in [SIGINT, SIGTERM] {
            signal(sig, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            source.setEventHandler {
                NSApp.terminate(nil)
            }
            source.resume()
            signalSources.append(source)
        }
    }

    @objc private func snapToWezTermAction() {
        windowController?.snapToWezTerm()
    }

    @objc private func togglePinAction() {
        windowController?.togglePin()
    }

    @objc private func cycleGlassPresetAction() {
        windowController?.cyclePreset()
    }

    @objc private func selectGlassPresetAction(_ sender: NSMenuItem) {
        guard let raw = sender.representedObject as? String,
              let preset = GlassPreset(rawValue: raw) else {
            return
        }
        windowController?.setPreset(preset)
    }

    @objc private func reloadAction() {
        windowController?.reloadPage()
    }
}

private let parsedConfig: LaunchConfig = {
    let args = Array(CommandLine.arguments.dropFirst())
    do {
        return try LaunchConfig.parse(arguments: args)
    } catch let error as LaunchConfigError {
        let message = "\(error.description)\n\n\(LaunchConfig.usageText)\n"
        FileHandle.standardError.write(Data(message.utf8))
        exit(2)
    } catch {
        let message = "\(error)\n\n\(LaunchConfig.usageText)\n"
        FileHandle.standardError.write(Data(message.utf8))
        exit(2)
    }
}()

if parsedConfig.showHelp {
    FileHandle.standardOutput.write(Data((LaunchConfig.usageText + "\n").utf8))
    exit(0)
}

let app = NSApplication.shared
app.setActivationPolicy(.regular)
let delegate = AppDelegate(config: parsedConfig)
app.delegate = delegate
withExtendedLifetime(delegate) {
    app.run()
}
