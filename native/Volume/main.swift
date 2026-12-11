import AudioToolbox
import CoreAudio
import Foundation

// streamdock-volume: changes the default output device's volume or mute through CoreAudio.
// osascript takes ~0.3 s for the same work (#56), and a fresh process still spends ~0.13 s connecting
// to the audio system, so the backend keeps one `serve` process and sends it one command per line.
// Commands and answers, one line each:
//   step <points> -> the new level 0...100, or "missing value" when the device has no software volume
//   mute          -> "muted" / "unmuted", or "missing value" when the device has no mute
//   anything else -> "invalid"; a CoreAudio failure -> "error"
// The default output device is looked up for every command (it can change while serving).
// `streamdock-volume step <points>` / `mute` runs one command and exits (exit 2 on bad arguments).

private func address(_ selector: AudioObjectPropertySelector,
                     _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
}

private func defaultOutput() -> AudioObjectID? {
    var device = AudioObjectID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout<AudioObjectID>.size)
    var where_ = address(kAudioHardwarePropertyDefaultOutputDevice)
    let status = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &where_, 0, nil, &size, &device)
    return status == noErr && device != kAudioObjectUnknown ? device : nil
}

/// The property when the device has it and lets it be set; nil otherwise.
private func settable(_ device: AudioObjectID, _ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress? {
    var where_ = address(selector, kAudioDevicePropertyScopeOutput)
    guard AudioObjectHasProperty(device, &where_) else { return nil }
    var canSet: DarwinBoolean = false
    guard AudioObjectIsPropertySettable(device, &where_, &canSet) == noErr, canSet.boolValue else { return nil }
    return where_
}

private func read<T: BitwiseCopyable>(_ device: AudioObjectID, _ where_: AudioObjectPropertyAddress, _ initial: T) -> T? {
    var value = initial
    var where_ = where_
    var size = UInt32(MemoryLayout<T>.size)
    return AudioObjectGetPropertyData(device, &where_, 0, nil, &size, &value) == noErr ? value : nil
}

private func write<T: BitwiseCopyable>(_ device: AudioObjectID, _ where_: AudioObjectPropertyAddress, _ value: T) -> Bool {
    var value = value
    var where_ = where_
    return AudioObjectSetPropertyData(device, &where_, 0, nil, UInt32(MemoryLayout<T>.size), &value) == noErr
}

/// Runs one command against the current default output device and returns the answer line.
private func perform(_ command: VolumeCommand) -> String {
    guard let device = defaultOutput() else { return "error" }
    switch command {
    case .step(let points):
        guard let volume = settable(device, kAudioHardwareServiceDeviceProperty_VirtualMainVolume) else { return "missing value" }
        guard let scalar = read(device, volume, Float32(0)) else { return "error" }
        let current = VolumeStep.level(scalar: scalar)
        let next = VolumeStep.next(level: current, points: points)
        if next != current, !write(device, volume, VolumeStep.scalar(level: next)) { return "error" }
        return String(next)
    case .toggleMute:
        guard let mute = settable(device, kAudioDevicePropertyMute) else { return "missing value" }
        guard let muted = read(device, mute, UInt32(0)) else { return "error" }
        let next: UInt32 = muted == 0 ? 1 : 0
        guard write(device, mute, next) else { return "error" }
        return next == 1 ? "muted" : "unmuted"
    }
}

setvbuf(stdout, nil, _IOLBF, 0)
let arguments = Array(CommandLine.arguments.dropFirst())
if arguments == ["serve"] {
    // The first CoreAudio call connects to the audio system (~0.12 s): pay it now, not on the first key.
    _ = defaultOutput()
    // Ends when the backend closes stdin (or exits).
    while let line = readLine() {
        let words = line.split(separator: " ", omittingEmptySubsequences: true).map(String.init)
        print(VolumeCommand(arguments: words).map(perform) ?? "invalid")
    }
    exit(0)
}
guard let command = VolumeCommand(arguments: arguments) else {
    FileHandle.standardError.write(Data("usage: streamdock-volume serve | step <-100...100> | mute\n".utf8))
    exit(2)
}
let answer = perform(command)
print(answer)
exit(answer == "error" ? 1 : 0)
