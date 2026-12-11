@main
struct VolumeStepTests {
    static func main() {
        precondition(VolumeCommand(arguments: ["step", "6"]) == .step(6))
        precondition(VolumeCommand(arguments: ["step", "-6"]) == .step(-6))
        precondition(VolumeCommand(arguments: ["step", "-0"]) == .step(0))
        precondition(VolumeCommand(arguments: ["step", "100"]) == .step(100))
        precondition(VolumeCommand(arguments: ["mute"]) == .toggleMute)
        for bad in [[], ["step"], ["step", "101"], ["step", "-101"], ["step", "6x"], ["step", "1.5"],
                    ["mute", "now"], ["serve"], ["volume", "6"], ["step", "6", "7"]] {
            precondition(VolumeCommand(arguments: bad) == nil, "must reject \(bad)")
        }

        precondition(VolumeStep.level(scalar: 0.23) == 23)
        precondition(VolumeStep.level(scalar: 0.235) == 24, "rounds to the nearest level")
        precondition(VolumeStep.level(scalar: -0.1) == 0 && VolumeStep.level(scalar: 1.5) == 100)
        precondition(VolumeStep.next(level: 50, points: 6) == 56)
        precondition(VolumeStep.next(level: 3, points: -6) == 0)
        precondition(VolumeStep.next(level: 98, points: 6) == 100)
        for level in 0...100 {
            precondition(VolumeStep.level(scalar: VolumeStep.scalar(level: level)) == level, "level \(level) round-trips")
        }
        print("Volume step tests passed")
    }
}
