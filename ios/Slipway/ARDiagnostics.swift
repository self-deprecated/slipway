import RealityKit
import ARKit
import MetricKit
import SwiftUI
import os

/// Keep a bounded, local trace across relaunches. Never retain camera frames or page data.
final class ARDiagnostics: NSObject, MXMetricManagerSubscriber, @unchecked Sendable {
    static let shared = ARDiagnostics()
    private let queue = DispatchQueue(label: "slipway.ar.trace")
    private let file = URL.applicationSupportDirectory.appending(path: "live-ar.log")
    private let process = UUID().uuidString.prefix(6)
    private var timer: DispatchSourceTimer?
    private var pending: Date?
    private var stalled = false
    private var generation = 0

    var report: String {
        queue.sync { (try? String(contentsOf: file, encoding: .utf8)) ?? "" }
    }

    private static func footprintMB() -> UInt64 {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout.size(ofValue: info) / MemoryLayout<integer_t>.size)
        let result = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
            }
        }
        return result == KERN_SUCCESS ? info.phys_footprint / 1_048_576 : 0
    }

    private func append(_ message: String, at date: Date = Date()) {
        let stamp = date.formatted(.iso8601.time(includingFractionalSeconds: true))
        let memory = os_proc_available_memory() / 1_048_576
        let line = "\(stamp) \(process) \(memory) MB available · \(Self.footprintMB()) MB app · \(message)\n"
        let old = (try? String(contentsOf: file, encoding: .utf8)) ?? ""
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? (String(old.suffix(48000)) + line).write(to: file, atomically: true, encoding: .utf8)
    }

    func record(_ message: String) {
        let date = Date()
        queue.async { self.append(message, at: date) }
    }

    func register() {
        for name in [UIApplication.didReceiveMemoryWarningNotification, UIApplication.didEnterBackgroundNotification, UIApplication.willEnterForegroundNotification] {
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { [weak self] note in
                guard let self else { return }
                let event = note.name.rawValue
                self.queue.async {
                    if FileManager.default.fileExists(atPath: self.file.path) { self.append(event) }
                }
            }
        }
        MXMetricManager.shared.add(self)
        queue.async {
            if FileManager.default.fileExists(atPath: self.file.path) { self.append("App launched") }
        }
    }

    func didReceive(_ payloads: [MXDiagnosticPayload]) {
        queue.async {
            guard FileManager.default.fileExists(atPath: self.file.path) else { return }
            for payload in payloads {
                for hang in payload.hangDiagnostics ?? [] {
                    self.append("iOS hang \(hang.hangDuration) · \(hang.applicationVersion) · \(payload.timeStampBegin)–\(payload.timeStampEnd)")
                }
                for crash in payload.crashDiagnostics ?? [] {
                    self.append("iOS crash \(crash.terminationReason ?? "unknown") · \(crash.applicationVersion) · \(payload.timeStampBegin)–\(payload.timeStampEnd)")
                }
            }
        }
    }

    // One outstanding ping only. The logging queue can still record a blocked main thread.
    func monitor(_ camera: ARView?) {
        queue.async { [weak camera] in
            self.timer?.cancel()
            self.timer = nil
            self.generation += 1
            self.pending = nil
            self.stalled = false
            guard let camera else { self.append("AR closed"); return }
            let generation = self.generation
            let timer = DispatchSource.makeTimerSource(queue: self.queue)
            timer.schedule(deadline: .now(), repeating: .seconds(1))
            timer.setEventHandler { [weak camera] in
                guard generation == self.generation else { return }
                if let pending = self.pending {
                    if !self.stalled && Date().timeIntervalSince(pending) > 1.5 {
                        self.stalled = true
                        self.append("Main thread unresponsive for 2 s")
                    }
                    return
                }
                self.pending = Date()
                DispatchQueue.main.async { [weak camera] in
                    let frame = camera?.session.currentFrame
                    let age = frame.map { Int((ProcessInfo.processInfo.systemUptime - $0.timestamp) * 1000) } ?? -1
                    let tracking = frame.map { String(describing: $0.camera.trackingState) } ?? "no frame"
                    self.queue.async {
                        guard generation == self.generation else { return }
                        self.pending = nil
                        if self.stalled { self.append("Main thread resumed"); self.stalled = false }
                        self.append("Camera age \(age) ms · \(tracking)")
                    }
                }
            }
            self.timer = timer
            timer.resume()
        }
    }
}

struct ARReportView: View {
    @State private var report = ARDiagnostics.shared.report
    var body: some View {
        ScrollView {
            Text(report.isEmpty ? "No Live AR sessions recorded." : report)
                .font(.caption.monospaced()).textSelection(.enabled).padding()
        }
        .navigationTitle("Live AR report")
        .toolbar {
            Button("Copy") { UIPasteboard.general.string = report }.disabled(report.isEmpty)
            Button("Clear") { ARDiagnostics.shared.clear(); report = "" }
        }
    }
}

extension ARDiagnostics {
    func clear() { queue.sync { try? FileManager.default.removeItem(at: file) } }
}
