import Foundation
import AVFoundation
import VideoToolbox
import CoreVideo

// upscale: a sharper, larger copy of a video with Apple's on-device super-resolution scalers (VideoToolbox).
//   1.5x and 2x: VTLowLatencySuperResolutionScaler, no download, sources up to 1280 px on their longest side.
//   4x: VTSuperResolutionScaler (UpscaleLarge.swift), sources up to 1920x1080, with a one-time model download from
//   Apple that only --download-model starts, so it happens when the person asks for it.
//
//   director-native upscale --file <video> --out <out.mov> [--scale 2|1.5|4] [--engine fast|model]
//   director-native upscale --check --width <w> --height <h>     which scales a source of that size supports, and the
//                                                                4x model's status ("large")
//   director-native upscale --download-model                     download the 4x model; progress lines, then {"model":"ready"}
//
// Video is re-encoded as HEVC at a high bitrate; audio is copied unchanged. Progress lines: {"progress": 0..1}.
// Last line: {"out", "width", "height", "frames", "scale"}.

private func supportedScales(_ w: Int, _ h: Int) -> [Double] {
    guard VTLowLatencySuperResolutionScalerConfiguration.isSupported else { return [] }
    return VTLowLatencySuperResolutionScalerConfiguration.supportedScaleFactors(frameWidth: w, frameHeight: h).map { Double($0) }.sorted()
}

private func limits() -> [String: Any] {
    let mx = VTLowLatencySuperResolutionScalerConfiguration.maximumDimensions
    let mn = VTLowLatencySuperResolutionScalerConfiguration.minimumDimensions
    return ["maxWidth": Int(mx?.width ?? 0), "maxHeight": Int(mx?.height ?? 0), "minWidth": Int(mn?.width ?? 0), "minHeight": Int(mn?.height ?? 0)]
}

func runUpscale(_ args: [String]) {
    if args.contains("--check") {
        guard let w = option("--width", in: args).flatMap(Int.init), let h = option("--height", in: args).flatMap(Int.init) else { fail("usage: director-native upscale --check --width <w> --height <h>", code: 2) }
        var out = limits()
        out["supported"] = VTLowLatencySuperResolutionScalerConfiguration.isSupported
        out["scales"] = supportedScales(w, h)
        out["large"] = largeStatus(w, h)
        emit(out)
        return
    }
    if args.contains("--download-model") { downloadLargeModel(); return }
    guard let file = option("--file", in: args), let outPath = option("--out", in: args) else {
        fail("usage: director-native upscale --file <video> --out <out.mov> [--scale 2|1.5|4]", code: 2)
    }
    let scale = Double(option("--scale", in: args) ?? "2") ?? 2
    let asset = AVURLAsset(url: URL(fileURLWithPath: file))
    let sem = DispatchSemaphore(value: 0)
    var result: Result<[String: Any], Error> = .failure(NSError(domain: "upscale", code: 0))
    Task {
        do {
            result = .success(try await (useLarge(asset: asset, scale: scale, engine: option("--engine", in: args))
                ? upscaleLarge(asset: asset, out: outPath)
                : upscale(asset: asset, out: outPath, scale: scale)))
        } catch { result = .failure(error) }
        sem.signal()
    }
    sem.wait()
    switch result {
    case .success(let obj): emit(obj)
    case .failure(let e): try? FileManager.default.removeItem(atPath: outPath); fail("upscaling failed: \(e.localizedDescription)")
    }
}

/// 4x uses the model scaler unless the source is small enough for the low-latency one and `--engine fast` asks for it
/// (or the model is not downloaded); `--engine model` always takes the model scaler. Other scales are low-latency.
private func useLarge(asset: AVURLAsset, scale: Double, engine: String?) async throws -> Bool {
    guard abs(scale - 4) < 0.01 else { return false }
    if engine == "model" { return true }
    guard let v = try await asset.loadTracks(withMediaType: .video).first else { return true }
    let n = try await v.load(.naturalSize)
    let fast = supportedScales(Int(n.width.rounded()), Int(n.height.rounded())).contains(4)
    if engine == "fast" { return !fast }
    let ready = largeConfig(Int(n.width.rounded()), Int(n.height.rounded()))?.configurationModelStatus == .ready
    return !(fast && !ready)
}

func err(_ msg: String) -> NSError { NSError(domain: "upscale", code: 1, userInfo: [NSLocalizedDescriptionKey: msg]) }

private func upscale(asset: AVURLAsset, out outPath: String, scale: Double) async throws -> [String: Any] {
    guard let vtrack = try await asset.loadTracks(withMediaType: .video).first else { throw err("the file has no video") }
    let atrack = try await asset.loadTracks(withMediaType: .audio).first
    let natural = try await vtrack.load(.naturalSize)
    let transform = try await vtrack.load(.preferredTransform)
    let fps = try await vtrack.load(.nominalFrameRate)
    let duration = try await asset.load(.duration).seconds
    let w = Int(natural.width.rounded()), h = Int(natural.height.rounded())
    let scales = supportedScales(w, h)
    guard !scales.isEmpty else {
        let l = limits()
        throw err("this Mac's upscaler takes video from \(l["minWidth"] ?? 0)x\(l["minHeight"] ?? 0) up to \(l["maxWidth"] ?? 0)x\(l["maxHeight"] ?? 0) pixels; this one is \(w)x\(h)")
    }
    guard let factor = scales.first(where: { abs($0 - scale) < 0.01 }) else {
        throw err("\(w)x\(h) video can be upscaled \(scales.map { String(format: "%gx", $0) }.joined(separator: " or ")), not \(String(format: "%gx", scale))")
    }
    let config = VTLowLatencySuperResolutionScalerConfiguration(frameWidth: w, frameHeight: h, scaleFactor: Float(factor))
    let ow = Int((Double(w) * factor).rounded()), oh = Int((Double(h) * factor).rounded())

    // Reader: frames in a pixel format the scaler takes, IOSurface-backed.
    let reader = try AVAssetReader(asset: asset)
    let formats = config.supportedPixelFormats
    guard let pixelFormat = formats.first(where: { $0 == kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange }) ?? formats.first else { throw err("the upscaler reports no pixel format") }
    let vout = AVAssetReaderTrackOutput(track: vtrack, outputSettings: [
        kCVPixelBufferPixelFormatTypeKey as String: pixelFormat,
        kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any](),
    ])
    vout.alwaysCopiesSampleData = false
    guard reader.canAdd(vout) else { throw err("cannot read the video track") }
    reader.add(vout)
    var aout: AVAssetReaderTrackOutput?
    if let atrack {
        let o = AVAssetReaderTrackOutput(track: atrack, outputSettings: nil)
        if reader.canAdd(o) { reader.add(o); aout = o }
    }

    // Writer: HEVC at a high bitrate for the larger size; audio passed through.
    let url = URL(fileURLWithPath: outPath)
    try? FileManager.default.removeItem(at: url)
    let writer = try AVAssetWriter(outputURL: url, fileType: .mov)
    let bitrate = max(8_000_000, Int(Double(ow * oh) * Double(fps > 0 ? fps : 30) * 0.12))
    let vin = AVAssetWriterInput(mediaType: .video, outputSettings: [
        AVVideoCodecKey: AVVideoCodecType.hevc, AVVideoWidthKey: ow, AVVideoHeightKey: oh,
        AVVideoCompressionPropertiesKey: [AVVideoAverageBitRateKey: bitrate, AVVideoExpectedSourceFrameRateKey: Int((fps > 0 ? fps : 30).rounded())],
    ])
    vin.transform = transform
    vin.expectsMediaDataInRealTime = false
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: vin, sourcePixelBufferAttributes: config.destinationPixelBufferAttributes)
    guard writer.canAdd(vin) else { throw err("cannot write HEVC at \(ow)x\(oh)") }
    writer.add(vin)
    var ain: AVAssetWriterInput?
    if aout != nil, let atrack {
        let hint = try await atrack.load(.formatDescriptions).first
        let i = AVAssetWriterInput(mediaType: .audio, outputSettings: nil, sourceFormatHint: hint)
        i.expectsMediaDataInRealTime = false
        if writer.canAdd(i) { writer.add(i); ain = i }
    }

    // The scaler sharpens detail but pulls saturated colours toward grey, so the colour (chroma) plane comes from a
    // conventional resize of the source and only the brightness (luma) plane, where the detail is, from the scaler.
    var transfer: VTPixelTransferSession?
    guard VTPixelTransferSessionCreate(allocator: nil, pixelTransferSessionOut: &transfer) == noErr, let transfer else { throw err("cannot create a pixel transfer session") }
    VTSessionSetProperty(transfer, key: kVTPixelTransferPropertyKey_ScalingMode, value: kVTScalingMode_Normal)
    var chromaPool: CVPixelBufferPool?
    CVPixelBufferPoolCreate(nil, nil, config.destinationPixelBufferAttributes as CFDictionary, &chromaPool)
    guard let chromaPool else { throw err("out of memory for the colour plane") }

    let processor = VTFrameProcessor()
    try processor.startSession(configuration: config)
    defer { processor.endSession() }
    guard reader.startReading() else { throw err(reader.error?.localizedDescription ?? "cannot start reading") }
    guard writer.startWriting() else { throw err(writer.error?.localizedDescription ?? "cannot start writing") }
    writer.startSession(atSourceTime: .zero)

    // The writer interleaves audio and video by time, so the audio is fed alongside the video, not after it.
    let audioTask: Task<Void, Error>? = (aout != nil && ain != nil) ? Task {
        while let s = aout!.copyNextSampleBuffer() {
            while !ain!.isReadyForMoreMediaData { try await Task.sleep(nanoseconds: 2_000_000) }
            guard ain!.append(s) else { throw err(writer.error?.localizedDescription ?? "cannot write the audio") }
        }
        ain!.markAsFinished()
    } : nil

    var frames = 0
    var lastReport = -1.0
    while let sample = vout.copyNextSampleBuffer() {
        guard let src = CMSampleBufferGetImageBuffer(sample) else { continue }
        let pts = CMSampleBufferGetPresentationTimeStamp(sample)
        guard let pool = adaptor.pixelBufferPool else { throw err(writer.error?.localizedDescription ?? "the writer has no buffer pool") }
        var dst: CVPixelBuffer?
        guard CVPixelBufferPoolCreatePixelBuffer(nil, pool, &dst) == kCVReturnSuccess, let dst else { throw err("out of memory for a \(ow)x\(oh) frame") }
        // Same colour space as the source (matrix, primaries, transfer), or the encoder guesses and colours shift.
        CVBufferPropagateAttachments(src, dst)
        guard let sf = VTFrameProcessorFrame(buffer: src, presentationTimeStamp: pts), let df = VTFrameProcessorFrame(buffer: dst, presentationTimeStamp: pts) else { throw err("the upscaler did not take frame \(frames)") }
        let params = VTLowLatencySuperResolutionScalerParameters(sourceFrame: sf, destinationFrame: df)
        try await processor.process(parameters: params)
        var plain: CVPixelBuffer?
        guard CVPixelBufferPoolCreatePixelBuffer(nil, chromaPool, &plain) == kCVReturnSuccess, let plain,
              VTPixelTransferSessionTransferImage(transfer, from: src, to: plain) == noErr else { throw err("cannot resize the colour of frame \(frames)") }
        copyChroma(from: plain, to: dst)
        while !vin.isReadyForMoreMediaData { try await Task.sleep(nanoseconds: 2_000_000) }
        guard adaptor.append(dst, withPresentationTime: pts) else { throw err(writer.error?.localizedDescription ?? "cannot write frame \(frames)") }
        frames += 1
        let p = duration > 0 ? min(1, pts.seconds / duration) : 0
        if p - lastReport >= 0.02 { emit(["progress": p]); lastReport = p }
    }
    vin.markAsFinished()
    try await audioTask?.value
    if reader.status == .failed { throw err(reader.error?.localizedDescription ?? "reading failed") }
    await writer.finishWriting()
    if writer.status != .completed { throw err(writer.error?.localizedDescription ?? "writing failed") }
    guard frames > 0 else { throw err("no frames were read") }
    return ["out": outPath, "width": ow, "height": oh, "frames": frames, "scale": factor]
}

/// Copies plane 1 (the interleaved CbCr plane of a bi-planar 4:2:0 buffer) row by row; both buffers are the same size.
func copyChroma(from a: CVPixelBuffer, to b: CVPixelBuffer) {
    CVPixelBufferLockBaseAddress(a, .readOnly)
    CVPixelBufferLockBaseAddress(b, [])
    defer { CVPixelBufferUnlockBaseAddress(a, .readOnly); CVPixelBufferUnlockBaseAddress(b, []) }
    guard CVPixelBufferGetPlaneCount(a) >= 2, CVPixelBufferGetPlaneCount(b) >= 2,
          let pa = CVPixelBufferGetBaseAddressOfPlane(a, 1), let pb = CVPixelBufferGetBaseAddressOfPlane(b, 1) else { return }
    let rows = min(CVPixelBufferGetHeightOfPlane(a, 1), CVPixelBufferGetHeightOfPlane(b, 1))
    let ra = CVPixelBufferGetBytesPerRowOfPlane(a, 1), rb = CVPixelBufferGetBytesPerRowOfPlane(b, 1)
    let bytes = min(ra, rb, CVPixelBufferGetWidthOfPlane(b, 1) * 2)
    for y in 0..<rows { memcpy(pb + y * rb, pa + y * ra, bytes) }
}

