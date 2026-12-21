// Run on a Mac with (cat ios/Slipway/TablePlacement.swift scripts/test-table-placement.swift) | swift -
let pose = TablePlacement([0, 1, 0], [1.506, 1, 0])!
precondition(pose.millimetres == 1506 && !pose.mismatch(1506))
precondition(pose.mismatch(1485) && !pose.mismatch(1486))
precondition(pose.faces([0, 2, 1]) && !pose.faces([0, 2, -1]))
for sign: Float in [-1, 1] {
    let end = pose.middle + pose.rotation.act([sign * 0.747, 0, 0])
    precondition(abs(end.x - (sign < 0 ? 0.006 : 1.500)) < 0.00001)
}
let rotated = TablePlacement([1, 1, 1], [1, 1, 2.4])!
precondition(rotated.mismatch(1506) && rotated.faces([0, 1, 1]))
precondition(simd_distance(rotated.rotation.act([0, 0, 0.001]), [-0.001, 0, 0]) < 0.000001)
precondition(TablePlacement(.zero, .zero) == nil)
precondition(TablePlacement(.zero, [1, 0.04, 0]) == nil)
print("Table placement passed")

// A small detected patch in the middle suffices for both rear corners, even
// when the phone moves between taps. No plane extent is needed by either ray.
let leftEye = SIMD3<Float>(0.35, 1.65, 0.8)
let rightEye = SIMD3<Float>(1.1, 1.5, 0.9)
let left = TablePlacement.project(origin: leftEye, direction: [0,1,0] - leftEye, height: 1)!
let right = TablePlacement.project(origin: rightEye, direction: [1.506,1,0] - rightEye, height: left.y)!
let edge = TablePlacement(left, right)!
precondition(edge.millimetres == 1506 && edge.faces(rightEye))
for bad: SIMD3<Float> in [[1,0,0], [1,1,0], [1,-0.001,0], .zero] {
    precondition(TablePlacement.project(origin: leftEye, direction: bad, height: 1) == nil)
}
precondition(TablePlacement.project(origin: leftEye, direction: [0,-1,0], height: 2) == nil)
for placement in [edge, rotated] {
    let (q, shift) = placement.adjusted(widthMM: 1506, tenths: 10, offset: [1,2,3])
    let a = SIMD3<Float>(-0.753,0,0)
    let b = -a
    precondition(simd_distance(q.act(a) + shift, placement.rotation.act(a + [0.001,0.002,0.003])) < 0.00001)
    let delta = placement.rotation.inverse.act(q.act(b) + shift) - b
    precondition(abs(delta.z - 0.02928) < 0.0001)
    precondition(abs(simd_distance(q.act(a), q.act(b)) - 1.506) < 0.00001)
}
print("Corner projection and angle adjustment passed")
