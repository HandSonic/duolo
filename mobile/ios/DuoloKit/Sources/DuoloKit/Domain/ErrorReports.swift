import Foundation

/// An error as it goes to Duolo's developers (docs/error-reporting.md, samples in mobile/contract/reports.json): what
/// failed and where in the app, nothing of the user's.
public struct ErrorReport: Codable, Hashable, Sendable {
    public struct Frame: Codable, Hashable, Sendable {
        public var module: String?
        /// From where the module is loaded.
        public var offset: UInt64?

        public init(module: String?, offset: UInt64?) {
            self.module = module
            self.offset = offset
        }
    }

    public struct Record: Codable, Hashable, Sendable {
        public let version, os: String
        /// The version of iOS.
        public let system: String?
        public let arch, program, kind, exception: String
        public let frames: [Frame]
        public let name, code, cause: String?
        public let facts: [String: String]?

        /// A crash of this app.
        public init(version: String, system: String?, arch: String, exception: String, frames: [Frame]) {
            self.version = version
            os = "ios"
            self.system = system
            self.arch = arch
            program = "phone"
            kind = "native"
            self.exception = exception
            self.frames = frames
            name = nil
            code = nil
            cause = nil
            facts = nil
        }

        fileprivate init(version: String, system: String, arch: String, cause: String, facts: [String: String]) {
            self.version = version
            os = "ios"
            self.system = system
            self.arch = arch
            program = "phone"
            kind = "failure"
            exception = ""
            frames = []
            name = "phone.submit"
            code = "deliveryFailed"
            self.cause = cause
            self.facts = facts
        }

        private enum CodingKeys: String, CodingKey {
            case version, os, system, arch, program, kind, exception, frames, name, code, cause, facts
        }

        public init(from decoder: Decoder) throws {
            let data = try decoder.container(keyedBy: CodingKeys.self)
            version = try data.decode(String.self, forKey: .version)
            os = try data.decode(String.self, forKey: .os)
            system = try data.decodeIfPresent(String.self, forKey: .system)
            arch = try data.decode(String.self, forKey: .arch)
            program = try data.decode(String.self, forKey: .program)
            kind = try data.decode(String.self, forKey: .kind)
            exception = try data.decodeIfPresent(String.self, forKey: .exception) ?? ""
            frames = try data.decodeIfPresent([Frame].self, forKey: .frames) ?? []
            name = try data.decodeIfPresent(String.self, forKey: .name)
            code = try data.decodeIfPresent(String.self, forKey: .code)
            cause = try data.decodeIfPresent(String.self, forKey: .cause)
            facts = try data.decodeIfPresent([String: String].self, forKey: .facts)
        }

        public func encode(to encoder: Encoder) throws {
            var data = encoder.container(keyedBy: CodingKeys.self)
            try data.encode(version, forKey: .version)
            try data.encode(os, forKey: .os)
            try data.encodeIfPresent(system, forKey: .system)
            try data.encode(arch, forKey: .arch)
            try data.encode(program, forKey: .program)
            try data.encode(kind, forKey: .kind)
            if kind == "failure" {
                try data.encodeIfPresent(name, forKey: .name)
                try data.encodeIfPresent(code, forKey: .code)
                try data.encodeIfPresent(cause, forKey: .cause)
                try data.encodeIfPresent(facts, forKey: .facts)
            } else {
                try data.encode(exception, forKey: .exception)
                try data.encode(frames, forKey: .frames)
            }
        }
    }

    public let day: String
    public var count: Int
    public let record: Record

    /// Servers run by Duolo's developers: with another one, nothing is sent.
    public static let officialServers = ["https://duolo.ottermind.cn", "https://duo.ottermind.cn", "https://duolo.io"]

    public static func isOfficial(_ server: URL) -> Bool {
        officialServers.contains(server.absoluteString.trimmingCharacters(in: ["/"]))
    }

    /// The calendar day `date` is on in UTC.
    public static func day(_ date: Date) -> String {
        String(date.ISO8601Format().prefix(10))
    }

    /// A failed delivery as seen on the phone. Only wire command names and known codes, never the command or the peer.
    public static func delivery(
        command: Command, error: AppError, link: SyncEngine.Link, version: String, system: String, arch: String, queued: Bool = false
    ) -> Record? {
        guard ["network", "server", "storage", "noReply", "noAnswer", "commandUnconfirmed", "internal"].contains(error.code),
            command.name.wholeMatch(of: /[a-z_]{1,40}/) != nil else { return nil }
        let state: String = switch link {
        case .connecting: "connecting"
        case .waiting: "waiting"
        case .unlinked: "unlinked"
        case .connected(let online): online ? "online" : "offline"
        }
        return Record(version: version, system: system, arch: arch, cause: error.code,
            facts: ["stage": queued ? "outbox" : "submit", "link": state, "command": command.name])
    }

    private static let signals = [4: "SIGILL", 5: "SIGTRAP", 6: "SIGABRT", 8: "SIGFPE", 9: "SIGKILL", 10: "SIGBUS", 11: "SIGSEGV"]
    private static let maxFrames = 64

    /// A crash as the system describes it (MetricKit): `system` is like `iPhone OS 18.1.1 (22B91)`, `callStacks` its
    /// `MXCallStackTree` as JSON.
    public static func crash(
        version: String, system: String, arch: String, signal: Int?, exceptionType: Int?, callStacks: Data
    ) -> Record {
        struct Tree: Decodable { let callStacks: [Stack] }
        struct Stack: Decodable { let threadAttributed: Bool?; let callStackRootFrames: [Node]? }
        struct Node: Decodable { let binaryName: String?; let offsetIntoBinaryTextSegment: UInt64?; let subFrames: [Node]? }

        let stacks = (try? JSONDecoder().decode(Tree.self, from: callStacks))?.callStacks ?? []
        // The thread that crashed.
        var node = (stacks.first { $0.threadAttributed == true } ?? stacks.first)?.callStackRootFrames?.first
        var frames: [Frame] = []
        while let at = node, frames.count < maxFrames {
            frames.append(Frame(module: at.binaryName, offset: at.offsetIntoBinaryTextSegment))
            node = at.subFrames?.first
        }
        let exception = signal.map { signals[$0] ?? "signal \($0)" } ?? exceptionType.map { "exception \($0)" } ?? "unknown"
        // The number alone, which is all the server takes.
        let number = system.split(separator: " ").first { $0.count <= 20 && $0.wholeMatch(of: /[0-9][0-9.]*/) != nil }
        return Record(version: version, system: number.map(String.init), arch: arch, exception: exception, frames: frames)
    }
}

/// The errors waiting on this phone to be sent and the ones sent, in a file. Sends at most once a day.
public actor ErrorReportQueue {
    public enum Answer: Sendable { case taken, refused, later }

    private struct Saved: Codable {
        var pending: [ErrorReport] = []
        var sent: [ErrorReport] = []
        var sentOn: String?
    }

    /// What one request takes, and what is kept of each.
    private static let most = 20

    private let file: URL
    private var saved: Saved
    private var generation = 0

    public init(file: URL) {
        self.file = file
        saved = (try? JSONDecoder().decode(Saved.self, from: Data(contentsOf: file))) ?? Saved()
    }

    public var pending: [ErrorReport] { saved.pending }
    /// Latest first.
    public var sent: [ErrorReport] { saved.sent }

    public func add(_ record: ErrorReport.Record, day: String) {
        if let same = saved.pending.firstIndex(where: { $0.day == day && $0.record == record }) {
            saved.pending[same].count += 1
        } else {
            if saved.pending.count >= Self.most {
                guard record.kind != "failure", let index = saved.pending.firstIndex(where: { $0.record.kind == "failure" }) else { return }
                saved.pending.remove(at: index)
            }
            saved.pending.append(ErrorReport(day: day, count: 1, record: record))
        }
        save()
    }

    public func send(today: String, post: @Sendable ([ErrorReport]) async -> Answer) async {
        let due = saved.pending
        guard !due.isEmpty, saved.sentOn != today else { return }
        // Before asking: another call meanwhile finds it done.
        let before = saved.sentOn
        saved.sentOn = today
        let era = generation
        let answer = await post(due)
        guard era == generation else { return }
        switch answer {
        case .taken: saved.sent = Array((due.reversed() + saved.sent).prefix(Self.most))
        case .refused: break
        case .later:
            saved.sentOn = before
            return
        }
        // Another occurrence may have arrived while waiting for the server.
        for report in due {
            if let i = saved.pending.firstIndex(where: { $0.day == report.day && $0.record == report.record }) {
                saved.pending[i].count -= report.count
            }
        }
        saved.pending.removeAll { $0.count <= 0 }
        save()
    }

    public func clear() {
        generation += 1
        saved.pending = []
        save()
    }

    private func save() {
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? JSONEncoder().encode(saved).write(to: file, options: .atomic)
    }
}
