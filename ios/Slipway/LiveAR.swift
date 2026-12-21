import ARKit
import AVFoundation
import RealityKit
import SwiftUI

@MainActor
final class TableScene: NSObject, ObservableObject {
    static var supported: Bool { ARWorldTrackingConfiguration.isSupported }
    let camera = ARView(frame: .zero, cameraMode: .ar, automaticallyConfigureSession: false)
    private let trace = ARDiagnostics.shared
    private let simple = UserDefaults.standard.bool(forKey: "simpleAR")
    private let width: Float
    private let model = Entity()
    private let geometry = BoxMesh()
    private var pending: [[Double]]?
    private var scheduled = false
    private var lastEditLog: TimeInterval = 0
    private var previous = [[Double]]()
    private var surface: AnchorEntity?
    private var left: AnchorEntity?
    private var pose: TablePlacement?
    @Published private(set) var hasLeft = false
    @Published private(set) var angle = 0
    private var placement: AnchorEntity?
    @Published var status = "Tap rear left, or aim at the tabletop and set height"
    @Published var running = false
    @Published var measured: Int?
    @Published var locked = false
    @Published var offset = SIMD3<Int32>.zero

    init(width: Float) {
        self.width = width
        super.init()
        model.addChild(geometry.entity)
        camera.renderOptions.insert(.disableGroundingShadows)
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "?"
        trace.record("Open build \(build) · iOS \(UIDevice.current.systemVersion) · one box \(simple)")
        camera.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(tap(_:))))
    }

    func start() async {
        guard await AVCaptureDevice.requestAccess(for: .video) else {
            status = "Allow Camera in Settings or close and use Quick Look"
            return
        }
        guard !Task.isCancelled, camera.window != nil else { return }
        let config = ARWorldTrackingConfiguration()
        config.planeDetection = [.horizontal]
        trace.record("Starting world tracking")
        trace.monitor(camera)
        camera.session.run(config)
        running = true
    }

    func reset() {
        trace.record("Reset")
        if let surface { camera.scene.removeAnchor(surface) }
        surface = nil
        if let left { camera.scene.removeAnchor(left) }
        left = nil
        hasLeft = false
        clearPlacement()
        status = "Tap rear left, or aim at the tabletop and set height"
    }

    private func clearPlacement() {
        if let placement { camera.scene.removeAnchor(placement) }
        model.removeFromParent()
        placement = nil
        pose = nil
        angle = 0
        measured = nil
        locked = false
        offset = .zero
        model.position = .zero
    }

    func redoRight() {
        guard !locked, let left else { return }
        clearPlacement()
        left.children.first?.isEnabled = true
        status = "Left saved · mark rear right again"
        trace.record("Redo right")
    }

    private var center: CGPoint { CGPoint(x: camera.bounds.midX, y: camera.bounds.midY) }

    func markCenter() { mark(center) }

    func setHeight() {
        guard running, left == nil, trackingReady() else { return }
        guard let point = detectSurface(center, exact: true) else {
            status = "Aim at a clear spot inside the tabletop and move slowly"
            trace.record("No surface at center")
            return
        }
        if let surface { camera.scene.removeAnchor(surface) }
        let reference = AnchorEntity(world: point)
        camera.scene.addAnchor(reference)
        surface = reference
        trace.record("Table height set")
        status = "Height set · mark rear left"
    }

    private func trackingReady() -> Bool {
        guard let frame = camera.session.currentFrame, case .normal = frame.camera.trackingState else {
            trace.record("Tracking limited")
            status = "Hold steady until tracking resumes"
            return false
        }
        return true
    }

    // Only the initial reference needs ARKit surface detection.
    private func detectSurface(_ point: CGPoint, exact: Bool) -> SIMD3<Float>? {
        let hits = camera.raycast(from: point, allowing: exact ? .existingPlaneGeometry : .existingPlaneInfinite,
                                  alignment: .horizontal)
        for hit in hits {
            guard let plane = hit.anchor as? ARPlaneAnchor, plane.classification != .floor else { continue }
            let p = hit.worldTransform.columns.3
            if !exact {
                let local = plane.transform.inverse * p
                let extent = plane.planeExtent
                let delta = SIMD2(local.x - plane.center.x, local.z - plane.center.z)
                let c = cos(extent.rotationOnYAxis), s = sin(extent.rotationOnYAxis)
                guard abs(c * delta.x - s * delta.y) <= extent.width / 2 + 0.15,
                      abs(s * delta.x + c * delta.y) <= extent.height / 2 + 0.15 else { continue }
            }
            return [p.x, p.y, p.z]
        }
        return nil
    }

    @objc private func tap(_ gesture: UITapGestureRecognizer) {
        mark(gesture.location(in: camera))
    }

    private func mark(_ point: CGPoint) {
        guard running, placement == nil, trackingReady(), let ray = camera.ray(through: point) else { return }
        let end: SIMD3<Float>
        if let reference = left ?? surface {
            let height = reference.position(relativeTo: nil).y
            guard let projected = TablePlacement.project(origin: ray.origin, direction: ray.direction, height: height) else {
                status = "Raise the phone above the table and point down"
                trace.record("Ray missed tabletop height")
                return
            }
            end = projected
            trace.record(left == nil ? "Projected left" : "Projected right")
        } else {
            guard let hit = detectSurface(point, exact: false) else {
                trace.record("Left surface missing")
                status = "Aim the crosshair inside the table and tap Set height"
                return
            }
            end = hit
            trace.record("Left surface detected")
        }
        place(end, eye: ray.origin)
    }

    private func place(_ end: SIMD3<Float>, eye: SIMD3<Float>) {
        guard let left else {
            let marker = AnchorEntity(world: end)
            marker.addChild(ModelEntity(mesh: .generateSphere(radius: 0.009),
                                        materials: [UnlitMaterial(color: .systemOrange)]))
            camera.scene.addAnchor(marker)
            self.left = marker
            hasLeft = true
            status = "Mark rear right · using left corner height"
            return
        }
        let start = left.position(relativeTo: nil)
        guard let pose = TablePlacement(start, end) else {
            trace.record("Rejected height or distance")
            status = "Move farther along the back edge and mark right"
            return
        }
        guard pose.faces(eye) else {
            trace.record("Rejected direction")
            status = "Corners reversed? Reset and start at rear left"
            return
        }
        trace.record("Pose accepted · \(previous.count) boxes · single mesh")
        let anchor = AnchorEntity(world: pose.middle)
        model.orientation = pose.rotation
        anchor.addChild(model)
        trace.record("Attaching anchor")
        camera.scene.addAnchor(anchor)
        trace.record("Attached")
        placement = anchor
        left.children.first?.isEnabled = false
        self.pose = pose
        let mm = pose.millimetres
        trace.record("Rear edge \(mm) mm")
        measured = mm
        status = (pose.mismatch(width) ? "⚠ Width mismatch · " : "") +
            "\(mm) / \(Int(width)) mm · 1:1"
    }

    func nudge(_ axis: Int, _ step: Int32) {
        guard !locked, let pose else { return }
        if axis == 3 { angle += Int(step) } else { offset[axis] += step }
        (model.orientation, model.position) = pose.adjusted(widthMM: width, tenths: angle, offset: offset)
    }

    // Center and dimensions in millimetres, followed by packed RGB.
    func update(_ input: [[Double]]) {
        let boxes: [[Double]] = simple ? [[0, 185, 4.5, Double(width) - 12, 370, 9, 16110489]] : input
        if previous.isEmpty { trace.record("First geometry · \(boxes.count) parts") }
        guard boxes.count <= BoxMesh.capacity, boxes.allSatisfy({ row in
            row.count == 7 && row.prefix(3).allSatisfy { abs($0) <= 10000 } &&
            row[3...5].allSatisfy { (0.1...10000).contains($0) } && (0...16777215).contains(row[6])
        }) else { return }
        // Keep only the most recent slider value while the GPU consumes the last frame.
        pending = boxes
        guard !scheduled else { return }
        applyPending()
    }

    private func applyPending() {
        scheduled = false
        guard let boxes = pending else { return }
        pending = nil
        guard boxes != previous else { return }
        let now = ProcessInfo.processInfo.systemUptime
        let logEdit = now - lastEditLog > 1
        if logEdit { trace.record("Mesh update · \(boxes.count) boxes") }
        do {
            try geometry.update(boxes)
            previous = boxes
            if logEdit {
                lastEditLog = now
                trace.record("Mesh ready")
            }
        } catch {
            trace.record("Mesh generation failed")
            status = "Couldn’t render this design. Try Quick Look."
        }
        scheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(80)) { [weak self] in
            self?.applyPending()
        }
    }
}

private struct CameraSurface: UIViewRepresentable {
    let camera: ARView
    func makeUIView(context: Context) -> ARView { camera }
    func updateUIView(_ uiView: ARView, context: Context) {}
}

struct LiveARPanel: View {
    @ObservedObject var scene: TableScene
    let close: () -> Void
    var body: some View {
        CameraSurface(camera: scene.camera)
            .overlay {
                if scene.running && scene.measured == nil {
                    Image(systemName: "plus.circle").font(.title).foregroundStyle(.white)
                        .shadow(color: .black, radius: 2).allowsHitTesting(false)
                } else if !scene.running {
                    Button("Start camera") { Task { await scene.start() } }
                        .buttonStyle(.borderedProminent)
                }
            }
            .overlay(alignment: .top) {
                HStack {
                    Text(scene.status).font(.caption).frame(maxWidth: .infinity)
                    Button("Reset") { scene.reset() }
                    Button("Close", action: close)
                }.padding(8).background(.regularMaterial)
            }
            .overlay(alignment: .bottom) {
                if scene.running && scene.measured == nil {
                    HStack {
                        if !scene.hasLeft { Button("Set height") { scene.setHeight() } }
                        Button(scene.hasLeft ? "Mark right" : "Mark left") { scene.markCenter() }
                            .buttonStyle(.borderedProminent)
                    }.buttonStyle(.bordered).padding(6).background(.regularMaterial, in: Capsule())
                } else if scene.measured != nil {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack {
                            Button(scene.locked ? "Unlock" : "Lock") { scene.locked.toggle() }
                            if !scene.locked {
                                Button("Redo right") { scene.redoRight() }
                                ForEach([3, 0, 2, 1], id: \.self) { axis in
                                    Button("−") { scene.nudge(axis, -1) }
                                    Text(axis == 3 ? String(format: "Angle %.1f°", Double(scene.angle) / 10)
                                         : "\(["Right", "Up", "Front"][axis]) \(scene.offset[axis]) mm")
                                        .font(.caption.monospacedDigit())
                                    Button("+") { scene.nudge(axis, 1) }
                                }
                            }
                        }.buttonStyle(.bordered).padding(6)
                    }.background(.regularMaterial)
                        .onAppear { ARDiagnostics.shared.record("Placement controls visible") }
                }
            }.clipped()
    }
}
