import simd

struct TablePlacement {
    let middle: SIMD3<Float>
    let rotation: simd_quatf
    let millimetres: Int

    init?(_ start: SIMD3<Float>, _ end: SIMD3<Float>) {
        let edge = SIMD3(end.x - start.x, 0, end.z - start.z)
        let length = simd_length(edge)
        guard abs(start.y - end.y) < 0.03, length > 0.05, length.isFinite, length < 100 else { return nil }
        let right = edge / length
        let up = SIMD3<Float>(0, 1, 0)
        middle = (start + end) / 2
        rotation = simd_quatf(simd_float3x3(columns: (right, up, simd_cross(right, up))))
        millimetres = Int((length * 1000).rounded())
    }

    func faces(_ eye: SIMD3<Float>) -> Bool {
        simd_dot(rotation.act([0, 0, 1]), eye - middle) > 0
    }

    func mismatch(_ expected: Float) -> Bool {
        abs(Float(millimetres) - expected) > 20
    }
}

extension TablePlacement {
    // Intersect a screen ray with the chosen tabletop, including the unscanned
    // area along its rear edge. Reject rays at the horizon or behind the camera.
    static func project(origin: SIMD3<Float>, direction: SIMD3<Float>, height: Float) -> SIMD3<Float>? {
        let ray = simd_normalize(direction)
        guard origin.y > height, ray.y < -0.02 else { return nil }
        let distance = (height - origin.y) / ray.y
        guard distance.isFinite, distance > 0, distance < 20 else { return nil }
        let point = origin + distance * ray
        return [point.x, height, point.z]
    }

    // Positive adjustments bring the right end forward while the left stays put.
    func adjusted(widthMM: Float, tenths: Int, offset: SIMD3<Int32>) -> (simd_quatf, SIMD3<Float>) {
        let turn = simd_quatf(angle: -Float(tenths) * .pi / 1800, axis: [0, 1, 0])
        let pivot = SIMD3<Float>(-widthMM / 2000, 0, 0)
        let shift = pivot - turn.act(pivot) + SIMD3<Float>(offset) / 1000
        return (rotation * turn, rotation.act(shift))
    }
}
