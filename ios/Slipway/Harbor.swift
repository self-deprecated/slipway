import SwiftUI

/// The app chrome follows the system appearance. The harbor illustration has its own dark background in both.
enum Harbor {
    static let canvas = adaptive(0xEEF4F6, 0x07121F)
    static let paper = adaptive(0xFFFFFF, 0x102234)
    static let ink = adaptive(0x0C273A, 0xF2F9FC)
    static let muted = adaptive(0x52697A, 0xA8BFCE)
    static let rule = adaptive(0xDCE6EA, 0x263D50)
    static let mint = adaptive(0x007453, 0x66E2BA)
    static let coral = adaptive(0xB63642, 0xFF9195)
    static let ochre = adaptive(0x8B5400, 0xFFD083)
    static let onAccent = adaptive(0xFFFFFF, 0x042334)
    // Keep active Markup readable over both light and dark web pages.
    static let toolbarFill = Color(red: 0, green: 0.39, blue: 0.52)

    private static func adaptive(_ light: Int, _ dark: Int) -> Color {
        Color(uiColor: UIColor { traits in
            let hex = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(red: CGFloat(hex >> 16) / 255, green: CGFloat(hex >> 8 & 255) / 255,
                           blue: CGFloat(hex & 255) / 255, alpha: 1)
        })
    }
}

extension View {
    func harborAction() -> some View {
        buttonStyle(.borderedProminent).foregroundStyle(Harbor.onAccent)
    }

    func paper(radius: CGFloat = 22) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        return background(Harbor.paper, in: shape)
            .overlay { shape.strokeBorder(Harbor.rule, lineWidth: 0.75).allowsHitTesting(false) }
    }
}

/// Used for the inbox, the iPad start screen, and sign-in. Keep the sail clear of the type at narrow widths.
struct HarborHeader: View {
    var subtitle: String
    var height: CGFloat = 164
    @ScaledMetric(relativeTo: .largeTitle) private var titleSize: CGFloat = 43
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Slipway")
                .font(.system(size: min(titleSize, 56), weight: .semibold, design: .serif))
                .tracking(-1.6)
                .minimumScaleFactor(0.7)
                .lineLimit(1)
                .accessibilityAddTraits(.isHeader)
            Text(subtitle)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(Color(red: 0.79, green: 0.9, blue: 0.96))
                .fixedSize(horizontal: false, vertical: true)
        }
        .foregroundStyle(.white)
        .padding(.leading, 22)
        .padding(.vertical, 30)
        .frame(maxWidth: typeSize.isAccessibilitySize ? 300 : 215, alignment: .leading)
        .frame(maxWidth: .infinity, minHeight: height, alignment: .leading)
        .background(alignment: .trailing) {
            Image(decorative: "Harbor").resizable().scaledToFill()
                .overlay {
                    LinearGradient(colors: [.black.opacity(0.15), .black.opacity(typeSize.isAccessibilitySize ? 0.6 : 0.05), .clear],
                                   startPoint: .leading, endPoint: .trailing)
                }
        }
        .clipShape(RoundedRectangle(cornerRadius: 26, style: .continuous))
    }
}

/// A stable, local nautical flag for each project. No preview requests, web scripts or cookies before opening it.
struct ProjectMark: View {
    let name: String
    var size: CGFloat = 50

    private var seed: Int {
        name.utf8.reduce(0) { ($0 &* 31 &+ Int($1)) & 0xFFFF }
    }

    var body: some View {
        Canvas { context, bounds in
            let palettes: [(Color, Color)] = [
                (Color(red: 0.05, green: 0.2, blue: 0.35), Color(red: 0.26, green: 0.81, blue: 0.86)),
                (Color(red: 0.09, green: 0.28, blue: 0.26), Color(red: 0.52, green: 0.81, blue: 0.62)),
                (Color(red: 0.30, green: 0.21, blue: 0.58), Color(red: 0.73, green: 0.65, blue: 0.96)),
                (Color(red: 0.68, green: 0.17, blue: 0.23), Color(red: 1, green: 0.54, blue: 0.4)),
                (Color(red: 0.13, green: 0.24, blue: 0.49), Color(red: 0.41, green: 0.67, blue: 1)),
                (Color(red: 0.56, green: 0.27, blue: 0.07), Color(red: 1, green: 0.73, blue: 0.28))
            ]
            let (ink, color) = palettes[seed % palettes.count]
            context.scaleBy(x: bounds.width / 48, y: bounds.height / 48)
            context.fill(Path(CGRect(x: 0, y: 0, width: 48, height: 48)), with: .color(ink))
            func shape(_ points: [(CGFloat, CGFloat)], _ fill: Color) {
                var path = Path()
                path.addLines(points.map { CGPoint(x: $0.0, y: $0.1) })
                path.closeSubpath()
                context.fill(path, with: .color(fill))
            }
            switch seed / palettes.count % 5 {
            case 0:
                shape([(0, 0), (48, 48), (0, 48)], color)
                shape([(0, 0), (0, 48), (24, 24)], .white)
            case 1:
                for x in stride(from: CGFloat(-48), to: 48, by: 24) {
                    shape([(x, 48), (x + 48, 0), (x + 60, 0), (x + 12, 48)], x == -24 ? .white : color)
                }
            case 2:
                shape([(0, 0), (48, 0), (48, 24), (0, 24)], color)
                context.fill(Path(ellipseIn: CGRect(x: 13, y: 13, width: 22, height: 22)), with: .color(.white))
            case 3:
                shape([(0, 0), (24, 0), (24, 24), (0, 24)], color)
                shape([(24, 24), (48, 24), (48, 48), (24, 48)], .white)
            default:
                shape([(0, 24), (24, 0), (48, 24), (24, 48)], color)
                shape([(14, 24), (24, 14), (34, 24), (24, 34)], .white)
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: size * 0.29, style: .continuous))
        .accessibilityHidden(true)
    }
}
