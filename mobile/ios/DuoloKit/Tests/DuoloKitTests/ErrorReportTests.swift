import Foundation
import Testing

@testable import DuoloKit

@Suite struct ErrorReportTests {
    let record = ErrorReport.Record(version: "0.3.0", system: "18.1.1", arch: "arm64", exception: "SIGSEGV", frames: [])

    private func queue() -> (ErrorReportQueue, URL) {
        let file = FileManager.default.temporaryDirectory.appending(path: "\(UUID().uuidString)/reports.json")
        return (ErrorReportQueue(file: file), file)
    }

    @Test func matchesTheContract() throws {
        let contract = try Repo.json("mobile/contract/reports.json")
        let ours = contract["accepted"].array.filter { $0["record"]["os"].string == "ios" }
        #expect(!ours.isEmpty)
        for json in ours { #expect(try JSONValue(encoding: json.decoded(ErrorReport.self)) == json) }
        #expect(contract["officialServers"].array.map(\.string) == ErrorReport.officialServers)
    }

    @Test func readsTheCrashedThread() {
        let json = """
            {"callStackPerThread":true,"callStacks":[
              {"threadAttributed":false,"callStackRootFrames":[{"binaryName":"UIKitCore","offsetIntoBinaryTextSegment":1}]},
              {"threadAttributed":true,"callStackRootFrames":[{"binaryName":"Duolo","offsetIntoBinaryTextSegment":4096,"address":7,
                "subFrames":[{"binaryName":"libdyld.dylib","offsetIntoBinaryTextSegment":20}]}]}]}
            """
        let crash = ErrorReport.crash(
            version: "0.3.0", system: "iPhone OS 18.1.1 (22B91)", arch: "arm64e", signal: 11, exceptionType: 1,
            callStacks: Data(json.utf8))
        #expect(crash.system == "18.1.1")
        #expect(crash.exception == "SIGSEGV")
        #expect(crash.frames == [.init(module: "Duolo", offset: 4096), .init(module: "libdyld.dylib", offset: 20)])
        let bare = ErrorReport.crash(version: "1", system: "", arch: "arm64", signal: nil, exceptionType: 6, callStacks: Data())
        #expect(bare.exception == "exception 6")
        #expect(bare.system == nil)
    }

    @Test func countsAndSendsOnceADay() async {
        let (queue, file) = queue()
        await queue.add(record, day: "2026-12-26")
        await queue.add(record, day: "2026-12-27")
        #expect(await ErrorReportQueue(file: file).pending.map(\.day) == ["2026-12-26", "2026-12-27"])
        await queue.send(today: "2026-12-27") { _ in .later }
        #expect(await queue.pending.count == 2)
        await queue.send(today: "2026-12-27") { _ in .taken }
        #expect(await queue.pending.isEmpty)
        #expect(await queue.sent.count == 2)
        await queue.add(record, day: "2026-12-27")
        await queue.send(today: "2026-12-27") { _ in Issue.record("sent twice on a day"); return .taken }
        await queue.send(today: "2026-12-28") { _ in .refused }
        #expect(await queue.pending.isEmpty)
        #expect(await queue.sent.count == 2)
    }

    @Test func deliveryHasNoContentAndCountsOnlyUnsentOccurrences() async throws {
        let command = Command.sendMessage(task: 143, text: "secret")
        let failure = try #require(ErrorReport.delivery(command: command, error: .noReply, link: .waiting,
            version: "1", system: "18", arch: "arm64"))
        #expect(failure.facts == ["link": "waiting", "command": "send_message", "stage": "submit"])
        #expect(!String(decoding: try JSONEncoder().encode(failure), as: UTF8.self).contains("secret"))
        #expect(ErrorReport.delivery(command: command, error: AppError("secret"), link: .waiting,
            version: "1", system: "18", arch: "arm64") == nil)
        let (queue, _) = queue()
        let day = "2026-12-27"
        await queue.add(failure, day: day)
        await queue.send(today: day) { _ in
            await queue.add(failure, day: day)
            return .taken
        }
        #expect(await queue.pending.first?.count == 1)
    }

    @Test func aCrashTakesPriorityAndClearingCancelsAnOutstandingDelivery() async throws {
        let (queue, _) = queue()
        let command = Command.sendMessage(task: 143, text: "secret")
        let queued = try #require(ErrorReport.delivery(command: command, error: .noReply, link: .waiting,
            version: "1", system: "18", arch: "arm64", queued: true))
        #expect(queued.facts?["stage"] == "outbox")
        for i in 1...20 { await queue.add(queued, day: String(format: "2026-12-%02d", i)) }
        let day = "2026-12-27"
        await queue.add(record, day: day)
        #expect(await queue.pending.count == 20)
        #expect(await queue.pending.last?.record == record)
        await queue.send(today: day) { _ in
            await queue.clear()
            await queue.add(record, day: day)
            return .taken
        }
        #expect(await queue.sent.isEmpty)
        #expect(await queue.pending.count == 1)
    }

    @Test func onlyOfficialServers() {
        #expect(ErrorReport.isOfficial(URL(string: "https://duolo.io/")!))
        #expect(!ErrorReport.isOfficial(URL(string: "https://duolo.example.com")!))
    }
}
