import AVFoundation
import CoreGraphics
import Foundation
import UIKit
import Vision

/// On-device camera guard & live QR code scanner with preview overlay.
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

    private var reader: ((String) -> Void)?
    private var scanID = UUID()
    private var scanningRear = false
    private weak var overlayVC: UIViewController?

    public func scan(
        generation: UInt64,
        rear: Bool,
        onPickGallery: (() -> Void)? = nil,
        completion: @escaping (String) -> Void
    ) {
        queue.async {
            guard self.reader == nil, self.fsm.isVisible(expectedGeneration: generation) else {
                completion("")
                return
            }
            let id = UUID()
            self.scanID = id
            self.reader = completion
            self.scanningRear = rear
            if rear {
                self.presentPreviewOverlay(onPickGallery: onPickGallery)
                self.start(generation: generation, rear: true)
            }
            self.queue.asyncAfter(deadline: .now() + 45) {
                if self.scanID == id { self.finishScan("") }
            }
        }
    }

    private func presentPreviewOverlay(onPickGallery: (() -> Void)?) {
        DispatchQueue.main.async {
            guard let rootVC = UIApplication.shared.connectedScenes
                .compactMap({ $0 as? UIWindowScene })
                .flatMap({ $0.windows })
                .first(where: { $0.isKeyWindow })?.rootViewController else { return }

            let vc = UIViewController()
            vc.modalPresentationStyle = .fullScreen
            vc.view.backgroundColor = UIColor(red: 7/255, green: 23/255, blue: 25/255, alpha: 1)

            let preview = AVCaptureVideoPreviewLayer(session: self.session)
            preview.videoGravity = .resizeAspectFill
            preview.frame = vc.view.bounds
            vc.view.layer.addSublayer(preview)

            let reticle = UIView()
            reticle.translatesAutoresizingMaskIntoConstraints = false
            reticle.layer.cornerRadius = 24
            reticle.layer.borderWidth = 3
            reticle.layer.borderColor = UIColor(red: 166/255, green: 242/255, blue: 206/255, alpha: 1).cgColor
            vc.view.addSubview(reticle)

            let stack = UIStackView()
            stack.axis = .vertical
            stack.spacing = 10
            stack.translatesAutoresizingMaskIntoConstraints = false
            if let onPickGallery = onPickGallery {
                let galleryBtn = UIButton(type: .system)
                galleryBtn.setTitle("Choose QR from gallery", for: .normal)
                galleryBtn.setTitleColor(UIColor(red: 7/255, green: 23/255, blue: 25/255, alpha: 1), for: .normal)
                galleryBtn.backgroundColor = UIColor(red: 166/255, green: 242/255, blue: 206/255, alpha: 1)
                galleryBtn.layer.cornerRadius = 14
                galleryBtn.heightAnchor.constraint(equalToConstant: 48).isActive = true
                galleryBtn.addAction(UIAction { [weak self] _ in
                    self?.endScan(invokeCallback: false)
                    onPickGallery()
                }, for: .touchUpInside)
                stack.addArrangedSubview(galleryBtn)
            }
            let cancelBtn = UIButton(type: .system)
            cancelBtn.setTitle("Cancel", for: .normal)
            cancelBtn.setTitleColor(.white, for: .normal)
            cancelBtn.backgroundColor = UIColor(red: 24/255, green: 54/255, blue: 58/255, alpha: 1)
            cancelBtn.layer.cornerRadius = 14
            cancelBtn.heightAnchor.constraint(equalToConstant: 48).isActive = true
            cancelBtn.addAction(UIAction { [weak self] _ in
                self?.endScan()
            }, for: .touchUpInside)
            stack.addArrangedSubview(cancelBtn)
            vc.view.addSubview(stack)

            NSLayoutConstraint.activate([
                reticle.centerXAnchor.constraint(equalTo: vc.view.centerXAnchor),
                reticle.centerYAnchor.constraint(equalTo: vc.view.centerYAnchor),
                reticle.widthAnchor.constraint(equalToConstant: 248),
                reticle.heightAnchor.constraint(equalToConstant: 248),
                stack.leadingAnchor.constraint(equalTo: vc.view.leadingAnchor, constant: 22),
                stack.trailingAnchor.constraint(equalTo: vc.view.trailingAnchor, constant: -22),
                stack.bottomAnchor.constraint(equalTo: vc.view.safeAreaLayoutGuide.bottomAnchor, constant: -20),
            ])

            self.overlayVC = vc
            rootVC.present(vc, animated: true)
        }
    }

    private func finishScan(_ text: String, invokeCallback: Bool = true) {
        let callback = reader
        reader = nil
        if scanningRear {
            scanningRear = false
            activeGeneration = 0
            session.stopRunning()
        }
        DispatchQueue.main.async {
            if let vc = self.overlayVC {
                self.overlayVC = nil
                vc.dismiss(animated: true)
            }
        }
        if invokeCallback {
            callback?(text)
        }
    }

    public func endScan(invokeCallback: Bool = true) {
        queue.async { self.finishScan("", invokeCallback: invokeCallback) }
    }

    public func start(generation: UInt64, rear: Bool = false) {
        queue.async {
            guard !rear || self.scanningRear else { return }
            self.activeGeneration = generation
            let desiredPos: AVCaptureDevice.Position = rear ? .back : .front
            guard let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: desiredPos)
                ?? (rear ? AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .front) : nil),
                  let input = try? AVCaptureDeviceInput(device: device) else {
                if rear {
                    self.finishScan("")
                } else {
                    self.fsm.onBiometricFailure(callbackGeneration: generation, reason: .cameraError)
                }
                return
            }
            self.session.beginConfiguration()
            if self.session.canSetSessionPreset(rear ? .hd1280x720 : .vga640x480) {
                self.session.sessionPreset = rear ? .hd1280x720 : .vga640x480
            }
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
        let minInterval: TimeInterval = scanningRear ? 0.12 : 0.18
        guard now - lastAnalyzedMono >= minInterval else { return }
        lastAnalyzedMono = now
        let gen = activeGeneration
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        guard gen != 0 else { return }
        if reader != nil, fsm.isVisible(expectedGeneration: gen) {
            let qr = VNDetectBarcodesRequest()
            qr.symbologies = [.qr]
            try? VNImageRequestHandler(cvPixelBuffer: pixelBuffer, orientation: .up).perform([qr])
            if let value = qr.results?.first?.payloadStringValue, (value.hasPrefix("SEYRU2.") || value.hasPrefix("SEYRU3.")), value.utf8.count <= 220 {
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

    public static func decodeQr(from cgImage: CGImage) -> String? {
        let qr = VNDetectBarcodesRequest()
        qr.symbologies = [.qr]
        try? VNImageRequestHandler(cgImage: cgImage, orientation: .up).perform([qr])
        if let value = qr.results?.first?.payloadStringValue,
           (value.hasPrefix("SEYRU2.") || value.hasPrefix("SEYRU3.")),
           value.utf8.count <= 220 {
            return value
        }
        return nil
    }
}
