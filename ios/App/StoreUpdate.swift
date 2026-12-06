import UIKit

/// The usual App Store update prompt. Apple has no built-in one, so once a day,
/// when the app comes to the front, it asks the App Store which version is out.
/// If that is newer than this one, and has been out a day (so every store has
/// it), a plain alert offers the App Store page. "Not now" leaves that version
/// alone for three days. Nothing is sent but the app's own bundle id.
@MainActor
enum StoreUpdate {
    private static let checkEvery: TimeInterval = 24 * 60 * 60
    private static let snooze: TimeInterval = 3 * 24 * 60 * 60
    private static let settle: TimeInterval = 24 * 60 * 60
    private static var checking = false

    static func watch() {
        NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { check() }
        }
    }

    private static func check() {
        let saved = UserDefaults.standard
        let now = Date().timeIntervalSince1970
        guard !checking, now - saved.double(forKey: "storeUpdateChecked") >= checkEvery,
              let bundle = Bundle.main.bundleIdentifier,
              let mine = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
              var ask = URLComponents(string: "https://itunes.apple.com/lookup") else { return }
        ask.queryItems = [
            URLQueryItem(name: "bundleId", value: bundle),
            URLQueryItem(name: "country", value: Locale.current.region?.identifier.lowercased() ?? "au"),
        ]
        guard let url = ask.url else { return }
        checking = true
        Task {
            defer { checking = false }
            let request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
            guard let reply = try? await URLSession.shared.data(for: request),
                  let body = try? JSONSerialization.jsonObject(with: reply.0) as? [String: Any],
                  let results = body["results"] as? [[String: Any]] else { return }
            saved.set(now, forKey: "storeUpdateChecked")
            guard let app = results.first,
                  let version = app["version"] as? String,
                  let page = (app["trackViewUrl"] as? String).flatMap(URL.init(string:)),
                  newer(version, than: mine) else { return }
            // Out for a day first, so the App Store page has it wherever the person is.
            if let out = (app["currentVersionReleaseDate"] as? String).flatMap({ ISO8601DateFormatter().date(from: $0) }),
               Date().timeIntervalSince(out) < settle { return }
            // A phone too old for the new version can't take it.
            if let least = app["minimumOsVersion"] as? String, newer(least, than: UIDevice.current.systemVersion) { return }
            if saved.string(forKey: "storeUpdateSkipped") == version,
               now - saved.double(forKey: "storeUpdateSkippedAt") < snooze { return }
            offer(version: version, page: page)
        }
    }

    private static func offer(version: String, page: URL) {
        let scene = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first { $0.activationState == .foregroundActive }
        // Something else is up (a share sheet, another alert): ask another day.
        guard let top = scene?.keyWindow?.rootViewController, top.presentedViewController == nil else {
            UserDefaults.standard.removeObject(forKey: "storeUpdateChecked")
            return
        }
        let name = Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? "this app"
        let alert = UIAlertController(title: "Update available", message: "A new version of \(name) is available.", preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Not now", style: .cancel) { _ in
            UserDefaults.standard.set(version, forKey: "storeUpdateSkipped")
            UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: "storeUpdateSkippedAt")
        })
        let update = UIAlertAction(title: "Update", style: .default) { _ in UIApplication.shared.open(page) }
        alert.addAction(update)
        alert.preferredAction = update
        top.present(alert, animated: true)
    }

    /// Whether version `a` is newer than `b`, part by part: 2.10.0 is newer than 2.9.1.
    private static func newer(_ a: String, than b: String) -> Bool {
        let x = a.split(separator: ".").map { Int($0) ?? 0 }
        let y = b.split(separator: ".").map { Int($0) ?? 0 }
        for i in 0..<max(x.count, y.count) {
            let p = i < x.count ? x[i] : 0, q = i < y.count ? y[i] : 0
            if p != q { return p > q }
        }
        return false
    }
}
