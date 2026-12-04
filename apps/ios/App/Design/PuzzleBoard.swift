import Foundation

struct MotionGate {
    static func allows(visible: Bool, surface: Bool, foreground: Bool, reduced: Bool, lowPower: Bool)
        -> Bool
    {
        visible && surface && foreground && !reduced && !lowPower
    }
}

final class PuzzleRandom {
    private var a, b, c, d: UInt32
    init(_ seed: String) {
        var h1: UInt32 = 1_779_033_703
        var h2: UInt32 = 3_144_134_277
        var h3: UInt32 = 1_013_904_242
        var h4: UInt32 = 2_773_480_762
        for unit in seed.utf16 {
            let k = UInt32(unit)
            h1 = h2 ^ ((h1 ^ k) &* 597_399_067)
            h2 = h3 ^ ((h2 ^ k) &* 2_869_860_233)
            h3 = h4 ^ ((h3 ^ k) &* 951_274_213)
            h4 = h1 ^ ((h4 ^ k) &* 2_716_044_179)
        }
        h1 = (h3 ^ (h1 >> 18)) &* 597_399_067
        h2 = (h4 ^ (h2 >> 22)) &* 2_869_860_233
        h3 = (h1 ^ (h3 >> 17)) &* 951_274_213
        h4 = (h2 ^ (h4 >> 19)) &* 2_716_044_179
        a = h1 ^ h2 ^ h3 ^ h4
        b = h2 ^ a
        c = h3 ^ a
        d = h4 ^ a
    }
    func next() -> Double {
        let t = a &+ b &+ d
        d &+= 1
        a = b ^ (b >> 9)
        b = c &+ (c << 3)
        c = ((c << 21) | (c >> 11)) &+ t
        return Double(t) / 4_294_967_296
    }
}

nonisolated struct PuzzleMove: Codable, Equatable { let tile, from, to, hand: Int }
private struct Hand {
    var hole: Int?
    var left = 0, backHole = -1, backCell = -1
    var next: Double
}
final class PuzzleBoard {
    static let corners = [0, 3, 12, 15]
    private(set) var cells: [Int]
    private var at = Array(repeating: -1, count: 16), busy = Array(repeating: 0.0, count: 16)
    // JS Set iteration is insertion ordered, including delete-and-reinsert.
    private var holes: [Int], hands: [Hand] = []
    private let random: PuzzleRandom
    init(seed: String, handSeed: String? = nil) {
        let start = PuzzleRandom(seed)
        random = PuzzleRandom(handSeed ?? UUID().uuidString)
        var channel = (0..<16).filter { !Self.corners.contains($0) }
        for i in stride(from: channel.count - 1, through: 1, by: -1) {
            channel.swapAt(i, Int(start.next() * Double(i + 1)))
        }
        let empty = Array(channel.prefix(6))
        holes = empty
        cells = (0..<16).filter { !empty.contains($0) }
        for (tile, cell) in cells.enumerated() { at[cell] = tile }
    }
    func start(_ now: Double) {
        hands = (0..<3).map { i in
            Hand(next: now + 20 + (i == 0 ? 0 : Double(i * 120) + random.next() * 60))
        }
    }
    func step(_ now: Double) -> [PuzzleMove] {
        var moves = [PuzzleMove]()
        for i in hands.indices where now >= hands[i].next {
            slide(i, now, &moves)
            hands[i].next = now + 300 + random.next() * 160
        }
        return moves
    }
    private func neighbor(_ p: Int, _ dx: Int, _ dy: Int) -> Int? {
        let x = p % 4 + dx
        let y = p / 4 + dy
        return (0..<4).contains(x) && (0..<4).contains(y) ? y * 4 + x : nil
    }
    private func movable(_ p: Int, _ now: Double) -> Bool {
        at[p] >= 0 && !Self.corners.contains(p) && busy[p] <= now
    }
    private func slide(_ i: Int, _ now: Double, _ moves: inout [PuzzleMove]) {
        for _ in 0..<4 {
            if hands[i].hole.map({ !holes.contains($0) || busy[$0] > now }) ?? true || hands[i].left <= 0 {
                let free = holes.filter { p in
                    busy[p] <= now && !hands.indices.contains { j in j != i && hands[j].hole == p }
                }
                guard !free.isEmpty else { return }
                hands[i].hole = free[Int(random.next() * Double(free.count))]
                hands[i].left = 2 + Int(random.next() * 3)
            }
            guard let hole = hands[i].hole else { return }
            var lines = [[Int]]()
            for (dx, dy) in [(1, 0), (-1, 0), (0, 1), (0, -1)] {
                guard let first = neighbor(hole, dx, dy), movable(first, now),
                    !(hands[i].backHole == hole && hands[i].backCell == first)
                else { continue }
                if let second = neighbor(first, dx, dy), movable(second, now), random.next() < 0.3 {
                    lines.append([first, second])
                } else {
                    lines.append([first])
                }
            }
            if lines.isEmpty {
                hands[i].left = 0
                continue
            }
            let line = lines[Int(random.next() * Double(lines.count))]
            let dest = [hole] + line.dropLast()
            let tiles = line.map { at[$0] }
            for p in [hole] + line { busy[p] = now + 320 }
            for p in line { at[p] = -1 }
            for (tile, to) in zip(tiles, dest) {
                moves.append(.init(tile: tile, from: cells[tile], to: to, hand: i))
                at[to] = tile
                cells[tile] = to
            }
            holes.removeAll { $0 == hole }
            holes.append(line.last!)
            hands[i].hole = line.last
            hands[i].backHole = line.last!
            hands[i].backCell = dest.last!
            hands[i].left -= 1
            return
        }
    }
}
