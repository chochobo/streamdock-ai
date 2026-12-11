// Pure rules for the volume tool, kept apart from CoreAudio so they can be tested.

/// The command the tool was started with.
enum VolumeCommand: Equatable {
    /// Change the output volume by this many points (0...100 scale).
    case step(Int)
    case toggleMute

    /// `step <points>` (points within -100...100) or `mute`; nil for anything else.
    init?(arguments: [String]) {
        switch arguments.count {
        case 1 where arguments[0] == "mute":
            self = .toggleMute
        case 2 where arguments[0] == "step":
            guard let points = Int(arguments[1]), (-100...100).contains(points) else { return nil }
            self = .step(points)
        default:
            return nil
        }
    }
}

enum VolumeStep {
    /// The device scalar (0...1) as the 0...100 level AppleScript reports.
    static func level(scalar: Float32) -> Int {
        Int((min(max(scalar, 0), 1) * 100).rounded())
    }

    /// The level after a step, clamped to 0...100.
    static func next(level: Int, points: Int) -> Int {
        min(max(level + points, 0), 100)
    }

    static func scalar(level: Int) -> Float32 {
        Float32(min(max(level, 0), 100)) / 100
    }
}
