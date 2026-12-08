import Foundation
import AVFoundation
import AudioToolbox

// isolate: split a recording into the voice and everything else, on this Mac, with Apple's voice isolation
// audio unit (AUSoundIsolation, the model behind the system Voice Isolation mic mode).
//
//   director-native isolate --file <audio> --voice <out.wav> --rest <out.wav> [--model high|standard]
//
// Each channel goes through the unit offline (manual rendering), so stereo stays stereo. The voice stem is the
// unit's output; the rest is the input minus the voice, sample-aligned, so voice + rest gives back the input.
// Long files go through in 60 s segments, each with 3 s of the audio before it to settle the unit (that output is
// dropped), so an hour-long recording takes about as much memory as a minute.
// Progress lines: {"progress": 0..1}. Last line: {"voice", "rest", "seconds", "channels", "rate", "model"}.

private func isolateError(_ code: Int, _ message: String) -> NSError { NSError(domain: "isolate", code: code, userInfo: [NSLocalizedDescriptionKey: message]) }

private func soundIsolationUnit() -> AVAudioUnit? {
    let desc = AudioComponentDescription(componentType: kAudioUnitType_Effect, componentSubType: kAudioUnitSubType_AUSoundIsolation,
                                         componentManufacturer: kAudioUnitManufacturer_Apple, componentFlags: 0, componentFlagsMask: 0)
    var out: AVAudioUnit?
    let sem = DispatchSemaphore(value: 0)
    AVAudioUnit.instantiate(with: desc, options: []) { unit, _ in out = unit; sem.signal() }
    sem.wait()
    return out
}

/// Runs samples of one channel through a fresh voice isolation unit, all scheduled at once. Returns the voice, the
/// same length as the input.
private func isolateSamples(_ x: UnsafeBufferPointer<Float>, rate: Double, highQuality: Bool) throws -> [Float] {
    guard let unit = soundIsolationUnit() else { throw isolateError(1, "this Mac has no voice isolation audio unit (needs macOS 13 or later)") }
    if let params = unit.auAudioUnit.parameterTree?.allParameters {
        for p in params {
            if p.address == AUParameterAddress(kAUSoundIsolationParam_WetDryMixPercent) { p.value = 100 }
            if p.address == AUParameterAddress(kAUSoundIsolationParam_SoundToIsolate) {
                p.value = AUValue(highQuality ? kAUSoundIsolationSoundType_HighQualityVoice : kAUSoundIsolationSoundType_Voice)
            }
        }
    }
    let engine = AVAudioEngine()
    let player = AVAudioPlayerNode()
    engine.attach(player)
    engine.attach(unit)
    guard let fmt = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1) else { throw isolateError(2, "unsupported sample rate \(rate)") }
    engine.connect(player, to: unit, format: fmt)
    engine.connect(unit, to: engine.mainMixerNode, format: fmt)
    let block: AVAudioFrameCount = 4096
    try engine.enableManualRenderingMode(.offline, format: fmt, maximumFrameCount: block)
    try engine.start()

    // The unit may hold back some audio (latency); render that much extra silence and drop it from the front.
    let latency = Int((unit.auAudioUnit.latency * rate).rounded())
    let tail = latency + Int(block)
    guard let input = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(x.count + tail)) else { throw isolateError(3, "out of memory") }
    input.frameLength = AVAudioFrameCount(x.count + tail)
    let ip = input.floatChannelData![0]
    ip.update(from: x.baseAddress!, count: x.count)
    for i in x.count..<(x.count + tail) { ip[i] = 0 }
    player.scheduleBuffer(input, completionHandler: nil)
    player.play()

    var out = [Float](repeating: 0, count: x.count + tail)
    guard let buf = AVAudioPCMBuffer(pcmFormat: engine.manualRenderingFormat, frameCapacity: block) else { throw isolateError(3, "out of memory") }
    var done = 0
    while done < out.count {
        let n = AVAudioFrameCount(min(Int(block), out.count - done))
        let status = try engine.renderOffline(n, to: buf)
        guard status == .success else { throw isolateError(4, "rendering stopped (status \(status.rawValue))") }
        let got = Int(buf.frameLength)
        let bp = buf.floatChannelData![0]
        for i in 0..<got { out[done + i] = bp[i] }
        done += got
    }
    player.stop()
    engine.stop()
    return Array(out[latency..<(latency + x.count)])
}

func runIsolate(_ args: [String]) {
    guard let file = option("--file", in: args), let voicePath = option("--voice", in: args), let restPath = option("--rest", in: args) else {
        fail("usage: director-native isolate --file <audio> --voice <out.wav> --rest <out.wav> [--model high|standard]", code: 2)
    }
    let model = option("--model", in: args) ?? "high"
    guard model == "high" || model == "standard" else { fail("--model must be high or standard", code: 2) }
    let audio: AVAudioFile
    do { audio = try AVAudioFile(forReading: URL(fileURLWithPath: file), commonFormat: .pcmFormatFloat32, interleaved: false) } catch { fail("cannot read \(file): \(error.localizedDescription)") }
    let fmt = audio.processingFormat
    let channels = Int(fmt.channelCount), total = Int(audio.length), rate = fmt.sampleRate
    guard channels >= 1, channels <= 2 else { fail("isolate takes mono or stereo audio; this file has \(channels) channels") }
    guard total > 0 else { fail("the file has no audio") }

    let settings: [String: Any] = [AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: rate, AVNumberOfChannelsKey: channels,
                                   AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false, AVLinearPCMIsNonInterleaved: false]
    var voiceOut: AVAudioFile?, restOut: AVAudioFile?
    do {
        try? FileManager.default.removeItem(atPath: voicePath)
        try? FileManager.default.removeItem(atPath: restPath)
        voiceOut = try AVAudioFile(forWriting: URL(fileURLWithPath: voicePath), settings: settings, commonFormat: .pcmFormatFloat32, interleaved: false)
        restOut = try AVAudioFile(forWriting: URL(fileURLWithPath: restPath), settings: settings, commonFormat: .pcmFormatFloat32, interleaved: false)
    } catch { fail("cannot write the stems: \(error.localizedDescription)") }

    // Segments overlap by `fade` frames: each runs a little past its end, and the next blends in from that tail, so a
    // seam never steps.
    let segment = Int((Double(option("--segment", in: args) ?? "60") ?? 60) * rate), preroll = Int(3 * rate), fade = Int(0.25 * rate)
    var start = 0
    var carry = [[Float]](repeating: [], count: channels)
    do {
        while start < total {
            let count = min(segment, total - start)
            let from = max(0, start - preroll), lead = start - from
            let want = lead + count + min(fade, total - start - count)
            guard let inBuf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(want)),
                  let v = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(count)),
                  let r = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(count)) else { fail("out of memory") }
            audio.framePosition = AVAudioFramePosition(from)
            try audio.read(into: inBuf, frameCount: AVAudioFrameCount(want))
            let got = Int(inBuf.frameLength)
            guard got > lead else { break }
            let n = min(count, got - lead)
            v.frameLength = AVAudioFrameCount(n); r.frameLength = AVAudioFrameCount(n)
            for c in 0..<channels {
                let x = inBuf.floatChannelData![c]
                var voice = try isolateSamples(UnsafeBufferPointer(start: x, count: got), rate: rate, highQuality: model == "high")
                // Blend in from what the previous segment said about these first frames.
                let prev = carry[c]
                for i in 0..<min(prev.count, n) { let w = Float(i + 1) / Float(prev.count + 1); voice[lead + i] = prev[i] * (1 - w) + voice[lead + i] * w }
                carry[c] = Array(voice[(lead + n)..<got])
                let vp = v.floatChannelData![c], rp = r.floatChannelData![c]
                for i in 0..<n { vp[i] = voice[lead + i]; rp[i] = x[lead + i] - voice[lead + i] }
                emit(["progress": (Double(start) + Double(n) * Double(c + 1) / Double(channels)) / Double(total)])
            }
            try voiceOut!.write(from: v)
            try restOut!.write(from: r)
            start += n
        }
    } catch { fail("voice isolation failed: \(error.localizedDescription)") }
    voiceOut = nil; restOut = nil
    guard start == total else { fail("voice isolation stopped early (\(start) of \(total) samples)") }
    emit(["voice": voicePath, "rest": restPath, "seconds": Double(total) / rate, "channels": channels, "rate": rate, "model": model])
}
