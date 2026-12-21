import RealityKit
import UIKit

/// Flat-shaded boxes in one entity. A face has four independent vertices so its
/// normal stays sharp. Only the positions and material ranges change on edits.
@MainActor
final class BoxMesh {
    static let capacity = 2000
    let entity = ModelEntity()
    private var palette = [Int]()
    private var materials = [SimpleMaterial]()
    private static let indices: [UInt16] = (0..<(capacity * 6)).flatMap { face -> [UInt16] in
        let n = UInt16(face * 4)
        return [n, n+1, n+2, n, n+2, n+3]
    }

    private struct Vertex {
        var position: SIMD3<Float>
        var normal: SIMD3<Float>
    }

    private static let corners: [Vertex] = {
        var result = [Vertex]()
        for axis in 0..<3 {
            for sign: Float in [-1, 1] {
                var normal = SIMD3<Float>.zero
                normal[axis] = sign
                for (u, v): (Float, Float) in [(-1,-1), (1,-1), (1,1), (-1,1)] {
                    var p = normal
                    p[(axis + 1) % 3] = u * sign
                    p[(axis + 2) % 3] = v
                    result.append(Vertex(position: p * 0.5, normal: normal))
                }
            }
        }
        return result
    }()

    @available(iOS 18, *)
    private static func makeBuffer() throws -> LowLevelMesh {
        let mesh = try LowLevelMesh(descriptor: .init(
            vertexCapacity: capacity * 24,
            vertexAttributes: [
                .init(semantic: .position, format: .float3, offset: 0),
                .init(semantic: .normal, format: .float3, offset: MemoryLayout<Vertex>.offset(of: \.normal)!)
            ],
            vertexLayouts: [.init(bufferIndex: 0, bufferStride: MemoryLayout<Vertex>.stride)],
            indexCapacity: indices.count, indexType: .uint16))
        mesh.withUnsafeMutableIndices { target in
            indices.withUnsafeBytes { target.copyMemory(from: $0) }
        }
        return mesh
    }

    func update(_ boxes: [[Double]]) throws {
        guard !boxes.isEmpty else { entity.isEnabled = false; return }
        let groups = Dictionary(grouping: boxes) { Int($0[6]) }
        let colors = groups.keys.sorted()
        var vertices = [Vertex]()
        vertices.reserveCapacity(boxes.count * 24)
        var ranges = [(start: Int, count: Int, bounds: BoundingBox)]()
        for rgb in colors {
            let start = vertices.count / 24
            var bounds = BoundingBox.empty
            for row in groups[rgb]! {
                let center = SIMD3(Float(row[0]), Float(row[1]), Float(row[2])) / 1000
                let size = SIMD3(Float(row[3]), Float(row[4]), Float(row[5])) / 1000
                bounds = bounds.union(center - size * 0.5)
                bounds = bounds.union(center + size * 0.5)
                for corner in Self.corners {
                    vertices.append(Vertex(position: center + corner.position * size, normal: corner.normal))
                }
            }
            ranges.append((start, vertices.count / 24 - start, bounds))
        }
        let changed = palette != colors
        if changed {
            materials = colors.map { rgb in
                let color = UIColor(red: CGFloat(rgb >> 16) / 255, green: CGFloat(rgb >> 8 & 255) / 255,
                                    blue: CGFloat(rgb & 255) / 255, alpha: 1)
                return SimpleMaterial(color: color, isMetallic: false)
            }
        }
        if #available(iOS 18, *) {
            let existing = entity.model?.mesh.lowLevelMesh
            let buffer = try existing ?? Self.makeBuffer()
            buffer.withUnsafeMutableBytes(bufferIndex: 0) { target in
                vertices.withUnsafeBytes { target.copyMemory(from: $0) }
            }
            buffer.parts.replaceAll(ranges.enumerated().map { index, range in
                .init(indexOffset: range.start * 36 * MemoryLayout<UInt16>.stride,
                      indexCount: range.count * 36, materialIndex: index, bounds: range.bounds)
            })
            if existing == nil {
                entity.model = ModelComponent(mesh: try MeshResource(from: buffer), materials: materials)
            } else if changed {
                entity.model?.materials = materials
            }
        } else {
            var descriptor = MeshDescriptor()
            descriptor.positions = .init(vertices.map(\.position))
            descriptor.normals = .init(vertices.map(\.normal))
            descriptor.primitives = .triangles(Self.indices.prefix(boxes.count * 36).map(UInt32.init))
            descriptor.materials = .perFace(ranges.enumerated().flatMap { index, range in
                Array(repeating: UInt32(index), count: range.count * 12)
            })
            entity.model = ModelComponent(mesh: try MeshResource.generate(from: [descriptor]), materials: materials)
        }
        palette = colors
        entity.isEnabled = true
    }
}
