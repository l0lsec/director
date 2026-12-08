import Foundation
import AVFoundation
import VideoToolbox
import CoreVideo

// 4x upscaling with VTSuperResolutionScaler: a temporal model (each frame also sees the previous source and output
// frame) for sources up to 1920x1080. Its model is downloaded from Apple once per Mac; only --download-model starts
// that, so upscaling never downloads anything by itself.

let LARGE_SCALE = 4
let LARGE_MAX_WIDTH = 1920
let LARGE_MAX_HEIGHT = 1080

func largeConfig(_ w: Int, _ h: Int) -> VTSuperResolutionScalerConfiguration? {
    guard VTSuperResolutionScalerConfiguration.isSupported, VTSuperResolutionScalerConfiguration.supportedScaleFactors.contains(LARGE_SCALE) else { return nil }
    return VTSuperResolutionScalerConfiguration(frameWidth: w, frameHeight: h, scaleFactor: LARGE_SCALE, inputType: .video, usePrecomputedFlow: false, qualityPrioritization: .normal, revision: VTSuperResolutionScalerConfiguration.defaultRevision)
}

private func modelName(_ s: VTSuperResolutionScalerConfiguration.ModelStatus) -> String {
    switch s {
    case .ready: return "ready"
    case .downloading: return "downloading"
    default: return "download"
    }
}

/// What --check reports for 4x: whether this Mac has it, the source sizes it takes, and whether its model is here.
func largeStatus(_ w: Int, _ h: Int) -> [String: Any] {
    let supported = VTSuperResolutionScalerConfiguration.isSupported && VTSuperResolutionScalerConfiguration.supportedScaleFactors.contains(LARGE_SCALE)
    var out: [String: Any] = ["supported": supported, "scales": supported ? [Double(LARGE_SCALE)] : [Double](), "maxWidth": LARGE_MAX_WIDTH, "maxHeight": LARGE_MAX_HEIGHT]
    // The model is the same for every size; ask with this size when the scaler takes it, else with a size it does.
    if supported, let c = largeConfig(w, h) ?? largeConfig(640, 360) {
        out["model"] = modelName(c.configurationModelStatus)
        out["downloaded"] = Double(c.configurationModelPercentageAvailable)
        out["fits"] = largeConfig(w, h) != nil
    } else {
        out["model"] = "unsupported"
        out["fits"] = false
    }
    return out
}

/// Downloads the 4x model, reporting {"progress"} lines from what the framework says is available, then {"model":"ready"}.
func downloadLargeModel() {
    guard let config = largeConfig(640, 360) else { fail("this Mac does not have the 4x upscaler (it needs macOS 26 on Apple silicon)") }
    if config.configurationModelStatus == .ready { emit(["model": "ready", "downloaded": 1.0]); return }
    let sem = DispatchSemaphore(value: 0)
    var failure: Error?
    config.downloadConfigurationModel { error in failure = error; sem.signal() }
    var last = -1.0
    while sem.wait(timeout: .now() + 0.25) == .timedOut {
        let p = Double(config.configurationModelPercentageAvailable)
        if p - last >= 0.01 { emit(["progress": p]); last = p }
    }
    if let failure { fail("the 4x upscaler's model could not be downloaded: \(failure.localizedDescription)") }
    guard config.configurationModelStatus == .ready else { fail("the 4x upscaler's model did not finish downloading; try again") }
    emit(["model": "ready", "downloaded": 1.0])
}

/// A buffer pool for `attrs` (the scaler's own source or destination attributes, or 4:2:0 for the encoder).
private func pool(_ attrs: [String: Any], _ what: String) throws -> CVPixelBufferPool {
    var p: CVPixelBufferPool?
    CVPixelBufferPoolCreate(nil, nil, attrs as CFDictionary, &p)
    guard let p else { throw err("out of memory for the \(what) frames") }
    return p
}
private func buffer(_ p: CVPixelBufferPool, _ what: String) throws -> CVPixelBuffer {
    var b: CVPixelBuffer?
    guard CVPixelBufferPoolCreatePixelBuffer(nil, p, &b) == kCVReturnSuccess, let b else { throw err("out of memory for a \(what) frame") }
    return b
}

/// Whether this Mac's HEVC encoder takes video this large, so a 4x copy is refused up front, not after minutes of work.
private func canEncodeHEVC(_ w: Int, _ h: Int) -> Bool {
    var s: VTCompressionSession?
    let st = VTCompressionSessionCreate(allocator: nil, width: Int32(w), height: Int32(h), codecType: kCMVideoCodecType_HEVC, encoderSpecification: nil, imageBufferAttributes: nil, compressedDataAllocator: nil, outputCallback: nil, refcon: nil, compressionSessionOut: &s)
    if let s { VTCompressionSessionInvalidate(s) }
    return st == noErr
}

func upscaleLarge(asset: AVURLAsset, out outPath: String) async throws -> [String: Any] {
    guard let vtrack = try await asset.loadTracks(withMediaType: .video).first else { throw err("the file has no video") }
    let atrack = try await asset.loadTracks(withMediaType: .audio).first
    let natural = try await vtrack.load(.naturalSize)
    let transform = try await vtrack.load(.preferredTransform)
    let fps = try await vtrack.load(.nominalFrameRate)
    let duration = try await asset.load(.duration).seconds
    let w = Int(natural.width.rounded()), h = Int(natural.height.rounded())
    guard VTSuperResolutionScalerConfiguration.isSupported else { throw err("this Mac does not have the 4x upscaler (it needs macOS 26 on Apple silicon)") }
    guard let config = largeConfig(w, h) else {
        throw err("the 4x upscaler takes video up to \(LARGE_MAX_WIDTH)x\(LARGE_MAX_HEIGHT) pixels (wider than tall, or square); this one is \(w)x\(h)")
    }
    guard config.configurationModelStatus == .ready else { throw err("the 4x upscaler's model is not on this Mac yet; download it first (one time, from Apple)") }
    let ow = w * LARGE_SCALE, oh = h * LARGE_SCALE
    guard canEncodeHEVC(ow, oh) else { throw err("this Mac cannot encode \(ow)x\(oh) video; use 2x instead") }

    // Reader: 4:2:0 frames as decoded; they are converted to the scaler's RGB format below.
    let reader = try AVAssetReader(asset: asset)
    let vout = AVAssetReaderTrackOutput(track: vtrack, outputSettings: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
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

    let url = URL(fileURLWithPath: outPath)
    try? FileManager.default.removeItem(at: url)
    let writer = try AVAssetWriter(outputURL: url, fileType: .mov)
    let rate = Double(fps > 0 ? fps : 30)
    let bitrate = min(200_000_000, max(8_000_000, Int(Double(ow * oh) * rate * 0.12)))
    let vin = AVAssetWriterInput(mediaType: .video, outputSettings: [
        AVVideoCodecKey: AVVideoCodecType.hevc, AVVideoWidthKey: ow, AVVideoHeightKey: oh,
        AVVideoCompressionPropertiesKey: [AVVideoAverageBitRateKey: bitrate, AVVideoExpectedSourceFrameRateKey: Int(rate.rounded())],
    ])
    vin.transform = transform
    vin.expectsMediaDataInRealTime = false
    let yuv: [String: Any] = [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
        kCVPixelBufferWidthKey as String: ow, kCVPixelBufferHeightKey as String: oh,
        kCVPixelBufferIOSurfacePropertiesKey as String: [String: Any](),
    ]
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: vin, sourcePixelBufferAttributes: yuv)
    guard writer.canAdd(vin) else { throw err("cannot write HEVC at \(ow)x\(oh)") }
    writer.add(vin)
    var ain: AVAssetWriterInput?
    if aout != nil, let atrack {
        let hint = try await atrack.load(.formatDescriptions).first
        let i = AVAssetWriterInput(mediaType: .audio, outputSettings: nil, sourceFormatHint: hint)
        i.expectsMediaDataInRealTime = false
        if writer.canAdd(i) { writer.add(i); ain = i }
    }

    // 4:2:0 -> the scaler's RGB in, its RGB out -> 4:2:0 for the encoder. Every buffer carries the source's colour
    // attachments, so both conversions use the same matrix and the colours come back where they started. The colour
    // (chroma) plane of the result comes from a plain resize of the source, as at 2x: the brightness plane carries
    // the detail, and the plain resize keeps saturated colours exactly.
    var transfer: VTPixelTransferSession?
    guard VTPixelTransferSessionCreate(allocator: nil, pixelTransferSessionOut: &transfer) == noErr, let transfer else { throw err("cannot create a pixel transfer session") }
    VTSessionSetProperty(transfer, key: kVTPixelTransferPropertyKey_ScalingMode, value: kVTScalingMode_Normal)
    let srcPool = try pool(config.sourcePixelBufferAttributes, "source")
    let dstPool = try pool(config.destinationPixelBufferAttributes, "upscaled")
    let plainPool = try pool(yuv, "resized")

    let processor = VTFrameProcessor()
    try processor.startSession(configuration: config)
    defer { processor.endSession() }
    guard reader.startReading() else { throw err(reader.error?.localizedDescription ?? "cannot start reading") }
    guard writer.startWriting() else { throw err(writer.error?.localizedDescription ?? "cannot start writing") }
    writer.startSession(atSourceTime: .zero)

    let audioTask: Task<Void, Error>? = (aout != nil && ain != nil) ? Task {
        while let s = aout!.copyNextSampleBuffer() {
            while !ain!.isReadyForMoreMediaData { try await Task.sleep(nanoseconds: 2_000_000) }
            guard ain!.append(s) else { throw err(writer.error?.localizedDescription ?? "cannot write the audio") }
        }
        ain!.markAsFinished()
    } : nil

    var frames = 0
    var lastReport = -1.0
    var previous: (source: VTFrameProcessorFrame, output: VTFrameProcessorFrame)?
    while let sample = vout.copyNextSampleBuffer() {
        guard let src = CMSampleBufferGetImageBuffer(sample) else { continue }
        let pts = CMSampleBufferGetPresentationTimeStamp(sample)
        let rgbIn = try buffer(srcPool, "source")
        CVBufferPropagateAttachments(src, rgbIn)
        guard VTPixelTransferSessionTransferImage(transfer, from: src, to: rgbIn) == noErr else { throw err("cannot convert frame \(frames) for the upscaler") }
        let rgbOut = try buffer(dstPool, "upscaled")
        CVBufferPropagateAttachments(src, rgbOut)
        guard let sf = VTFrameProcessorFrame(buffer: rgbIn, presentationTimeStamp: pts), let df = VTFrameProcessorFrame(buffer: rgbOut, presentationTimeStamp: pts),
              let params = VTSuperResolutionScalerParameters(sourceFrame: sf, previousFrame: previous?.source, previousOutputFrame: previous?.output, opticalFlow: nil, submissionMode: .sequential, destinationFrame: df)
        else { throw err("the upscaler did not take frame \(frames)") }
        try await processor.process(parameters: params)
        previous = (sf, df)

        guard let pool = adaptor.pixelBufferPool else { throw err(writer.error?.localizedDescription ?? "the writer has no buffer pool") }
        let dst = try buffer(pool, "encoder")
        CVBufferPropagateAttachments(src, dst)
        guard VTPixelTransferSessionTransferImage(transfer, from: rgbOut, to: dst) == noErr else { throw err("cannot convert upscaled frame \(frames)") }
        let plain = try buffer(plainPool, "resized")
        CVBufferPropagateAttachments(src, plain)
        guard VTPixelTransferSessionTransferImage(transfer, from: src, to: plain) == noErr else { throw err("cannot resize the colour of frame \(frames)") }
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
    return ["out": outPath, "width": ow, "height": oh, "frames": frames, "scale": Double(LARGE_SCALE)]
}
