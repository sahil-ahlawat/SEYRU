import AVFoundation
import Foundation
import Vision

/// On-device front camera face-count guard (~5 fps, immediate frame discard, zero embeddings).
public final class SeyruCameraGuard: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
    private let fsm: SeyruViewerGuardFSM
    private let session = AVCaptureSession()
    private let queue = DispatchQueue(label: "app.seyru.mobile.camera_guard")
    private var activeGeneration: UInt64 = 0
    private var lastAnalyzedMono: TimeInterval = 0

    public init(fsm: SeyruViewerGuardFSM) {
        self.fsm = fsm
        super.init()
    }

    private var reader: ((String)->Void)?
    private var scanID = UUID()
    private var scanningRear = false

    public func scan(generation: UInt64, rear: Bool, completion: @escaping (String)->Void) {
        queue.async {
            guard self.reader == nil, self.fsm.isVisible(expectedGeneration:generation) else { completion(""); return }
            let id = UUID()
            self.scanID = id
            self.reader = completion
            self.scanningRear = rear
            if rear { self.start(generation:generation,rear:true) }
            self.queue.asyncAfter(deadline:.now()+30) {
                if self.scanID == id { self.finishScan("") }
            }
        }
    }

    private func finishScan(_ text:String) {
        let callback = reader
        reader = nil
        if scanningRear {
            scanningRear = false
            activeGeneration = 0
            session.stopRunning()
        }
        callback?(text)
    }

    public func endScan() { queue.async { self.finishScan("") } }

    public func start(generation: UInt64, rear: Bool = false) {
        queue.async {
            guard !rear || self.scanningRear else { return }
            self.activeGeneration = generation
            guard let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: rear ? .back : .front),
                  let input = try? AVCaptureDeviceInput(device: device) else {
                self.fsm.onBiometricFailure(callbackGeneration: generation, reason: .cameraError)
                return
            }
            self.session.beginConfiguration()
            if self.session.canSetSessionPreset(.vga640x480) { self.session.sessionPreset = .vga640x480 }
            self.session.inputs.forEach { self.session.removeInput($0) }
            self.session.outputs.forEach { self.session.removeOutput($0) }
            if self.session.canAddInput(input) {
                self.session.addInput(input)
            }
            let output = AVCaptureVideoDataOutput()
            output.alwaysDiscardsLateVideoFrames = true
            output.setSampleBufferDelegate(self, queue: self.queue)
            if self.session.canAddOutput(output) {
                self.session.addOutput(output)
            }
            self.session.commitConfiguration()
            self.session.startRunning()
        }
    }

    public func stop() {
        queue.async {
            self.finishScan("")
            self.activeGeneration = 0
            if self.session.isRunning {
                self.session.stopRunning()
            }
        }
    }

    public func captureOutput(
        _ output: AVCaptureOutput,
        didOutput sampleBuffer: CMSampleBuffer,
        from connection: AVCaptureConnection
    ) {
        let now = ProcessInfo.processInfo.systemUptime
        guard now - lastAnalyzedMono >= 0.18 else { return }
        lastAnalyzedMono = now
        let gen = activeGeneration
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        guard gen != 0 else { return }
        if reader != nil, fsm.isVisible(expectedGeneration:gen) {
            let qr = VNDetectBarcodesRequest()
            qr.symbologies = [.qr]
            try? VNImageRequestHandler(cvPixelBuffer:pixelBuffer,orientation:.up).perform([qr])
            if let value = qr.results?.first?.payloadStringValue, value.hasPrefix("SEYRU2."), value.utf8.count <= 200 {
                finishScan(value)
            }
            if scanningRear || activeGeneration == 0 { return }
        } else if scanningRear { return }
        let request = VNDetectFaceRectanglesRequest { [weak self] req, err in
            guard let self = self else { return }
            if err != nil {
                self.fsm.onBiometricFailure(callbackGeneration: gen, reason: .cameraError)
                return
            }
            let count = (req.results as? [VNFaceObservation])?.count ?? 0
            self.fsm.onFaceCountSample(callbackGeneration: gen, faceCount: count)
        }
        let handler = VNImageRequestHandler(cvPixelBuffer: pixelBuffer, orientation: .leftMirrored)
        try? handler.perform([request])
    }
}
