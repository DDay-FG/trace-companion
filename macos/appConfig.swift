import Foundation

enum GlassPreset: String, CaseIterable, Sendable {
    case clear
    case frosted
    case smoke

    var displayName: String {
        switch self {
        case .clear: "Clear"
        case .frosted: "Frosted"
        case .smoke: "Smoke"
        }
    }

    var next: GlassPreset {
        switch self {
        case .clear: .frosted
        case .frosted: .smoke
        case .smoke: .clear
        }
    }
}

enum GlassTheme: String, CaseIterable, Sendable {
    case dark
    case light
}

struct GlassState: Codable, Equatable, Sendable {
    let native: Bool
    var docked: Bool
    var pinned: Bool
    var preset: String
    var theme: String
    var wezTermFound: Bool

    init(
        docked: Bool,
        pinned: Bool,
        preset: GlassPreset,
        theme: GlassTheme,
        wezTermFound: Bool
    ) {
        self.native = true
        self.docked = docked
        self.pinned = pinned
        self.preset = preset.rawValue
        self.theme = theme.rawValue
        self.wezTermFound = wezTermFound
    }

    func toJSONString() -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        guard let data = try? encoder.encode(self),
              let text = String(data: data, encoding: .utf8) else {
            return "{\"native\":true}"
        }
        return text
    }
}

enum LaunchConfigError: Error, CustomStringConvertible, Sendable {
    case missingValue(String)
    case invalidPort(String)
    case invalidURL(String)
    case invalidPreset(String)
    case invalidTheme(String)
    case invalidSmokeTestSeconds(String)
    case unknownFlag(String)

    var description: String {
        switch self {
        case .missingValue(let flag):
            "Missing value for \(flag)"
        case .invalidPort(let raw):
            "Invalid port '\(raw)'. Expected an integer between 1 and 65535."
        case .invalidURL(let raw):
            "Invalid URL '\(raw)'."
        case .invalidPreset(let raw):
            "Invalid preset '\(raw)'. Expected clear, frosted, or smoke."
        case .invalidTheme(let raw):
            "Invalid theme '\(raw)'. Expected dark or light."
        case .invalidSmokeTestSeconds(let raw):
            "Invalid --smoke-test value '\(raw)'. Expected a positive number of seconds."
        case .unknownFlag(let flag):
            "Unknown option '\(flag)'."
        }
    }
}

struct LaunchConfig: Equatable, Sendable {
    static let defaultPort = 47890

    let port: Int
    let cameraSafe: Bool
    let blurTerms: String?
    let startDocked: Bool
    let startPinned: Bool
    let preset: GlassPreset
    let theme: GlassTheme
    let urlOverride: URL?
    let smokeTestSeconds: Double?
    let showHelp: Bool

    var targetURL: URL {
        if let urlOverride {
            return urlOverride
        }
        var components = URLComponents()
        components.scheme = "http"
        components.host = "127.0.0.1"
        components.port = port
        components.path = "/"

        var items: [URLQueryItem] = [
            URLQueryItem(name: "glass", value: "1"),
        ]
        if cameraSafe {
            items.append(URLQueryItem(name: "cameraSafe", value: "1"))
        }
        if let blurTerms, !blurTerms.isEmpty {
            items.append(URLQueryItem(name: "blur", value: blurTerms))
        }
        components.queryItems = items

        return components.url ?? URL(string: "http://127.0.0.1:\(port)/?glass=1")!
    }

    static var usageText: String {
        """
        Usage: TraceCompanion [options]

        Native macOS frosted-glass companion window for Trace Companion.

        Options:
          --port <N>               Local server port on 127.0.0.1 (default: 47890)
          --camera-safe            Enable Camera Safe redaction (?cameraSafe=1)
          --blur <csv>             Additional comma-separated blur terms (?blur=...)
          --no-dock                Start without automatic WezTerm docking
          --pin                    Keep window pinned above normal windows
          --preset <name>          Initial glass preset: clear, frosted, smoke (default: frosted)
          --theme <name>           Initial glass theme: dark, light (default: dark)
          --url <url>              Override the URL loaded in the WebView
          --smoke-test <seconds>   Launch, print state JSON to stdout, and quit after N seconds
          -h, --help               Show this help text and exit
        """
    }

    static func parse(arguments: [String]) throws(LaunchConfigError) -> LaunchConfig {
        var port = defaultPort
        var cameraSafe = false
        var blurTerms: String?
        var startDocked = true
        var startPinned = false
        var preset: GlassPreset = .frosted
        var theme: GlassTheme = .dark
        var urlOverride: URL?
        var smokeTestSeconds: Double?
        var showHelp = false

        var index = 0
        while index < arguments.count {
            let rawArg = arguments[index]

            // macOS LaunchServices passes process serial numbers and Apple defaults flags.
            if rawArg.hasPrefix("-psn_") {
                index += 1
                continue
            }
            if rawArg.hasPrefix("-NS") || rawArg.hasPrefix("-Apple") {
                index += (index + 1 < arguments.count && !arguments[index + 1].hasPrefix("-")) ? 2 : 1
                continue
            }

            let (flag, inlineValue) = splitInlineFlag(rawArg)

            func consumeValue(for flagName: String) throws(LaunchConfigError) -> String {
                if let inlineValue {
                    return inlineValue
                }
                let nextIndex = index + 1
                guard nextIndex < arguments.count else {
                    throw .missingValue(flagName)
                }
                index = nextIndex
                return arguments[nextIndex]
            }

            switch flag {
            case "-h", "--help":
                showHelp = true
            case "--camera-safe":
                cameraSafe = true
            case "--no-dock":
                startDocked = false
            case "--pin":
                startPinned = true
            case "--port":
                let value = try consumeValue(for: "--port")
                guard let parsed = Int(value), (1...65535).contains(parsed) else {
                    throw .invalidPort(value)
                }
                port = parsed
            case "--blur":
                let value = try consumeValue(for: "--blur")
                let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
                blurTerms = trimmed.isEmpty ? nil : trimmed
            case "--preset":
                let value = try consumeValue(for: "--preset").lowercased()
                guard let parsed = GlassPreset(rawValue: value) else {
                    throw .invalidPreset(value)
                }
                preset = parsed
            case "--theme":
                let value = try consumeValue(for: "--theme").lowercased()
                guard let parsed = GlassTheme(rawValue: value) else {
                    throw .invalidTheme(value)
                }
                theme = parsed
            case "--url":
                let value = try consumeValue(for: "--url")
                guard let parsed = URL(string: value), parsed.scheme != nil else {
                    throw .invalidURL(value)
                }
                urlOverride = parsed
            case "--smoke-test":
                let value = try consumeValue(for: "--smoke-test")
                guard let parsed = Double(value), parsed.isFinite, parsed > 0 else {
                    throw .invalidSmokeTestSeconds(value)
                }
                smokeTestSeconds = parsed
            default:
                throw .unknownFlag(rawArg)
            }

            index += 1
        }

        return LaunchConfig(
            port: port,
            cameraSafe: cameraSafe,
            blurTerms: blurTerms,
            startDocked: startDocked,
            startPinned: startPinned,
            preset: preset,
            theme: theme,
            urlOverride: urlOverride,
            smokeTestSeconds: smokeTestSeconds,
            showHelp: showHelp
        )
    }

    private static func splitInlineFlag(_ arg: String) -> (String, String?) {
        guard arg.hasPrefix("--"), let equalsIndex = arg.firstIndex(of: "=") else {
            return (arg, nil)
        }
        let flag = String(arg[..<equalsIndex])
        let value = String(arg[arg.index(after: equalsIndex)...])
        return (flag, value)
    }
}
