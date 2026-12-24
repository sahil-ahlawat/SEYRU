package app.seyru.mobile.security

import android.content.Context
import android.os.SystemClock
import android.util.Size
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleOwner
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.face.FaceDetection
import com.google.mlkit.vision.face.FaceDetectorOptions
import java.util.concurrent.Executors

/**
 * On-device low-resolution front-camera face-count analyzer (S02).
 * Targets ~5 fps, discards every frame immediately, stores zero images/embeddings/telemetry.
 */
class SeyruCameraGuard(
    private val context: Context,
    private val fsm: SeyruViewerGuardFSM,
) {
    private val executor = Executors.newSingleThreadExecutor()
    private val detector = FaceDetection.getClient(
        FaceDetectorOptions.Builder()
            .setPerformanceMode(FaceDetectorOptions.PERFORMANCE_MODE_FAST)
            .setMinFaceSize(0.15f)
            .build(),
    )

    @Volatile
    private var activeGeneration: Long = -1L

    @Volatile
    private var lastAnalyzedMonoMs: Long = 0L

    private var cameraProvider: ProcessCameraProvider? = null

    @Volatile private var onCode: ((String) -> Unit)? = null
    @Volatile private var scanOnly = false
    private val main = android.os.Handler(android.os.Looper.getMainLooper())

    fun scan(owner: LifecycleOwner, generation: Long, rear: Boolean, callback: (String) -> Unit) {
        endScan()
        onCode = callback
        scanOnly = rear
        if (rear) start(owner, generation)
        main.postDelayed({ if (onCode === callback) endScan() }, 30000L)
    }

    fun endScan(value: String = "") {
        val cb = onCode
        onCode = null
        if (scanOnly) {
            activeGeneration = -1
            cameraProvider?.unbindAll()
            scanOnly = false
        }
        cb?.invoke(value)
    }

    private fun decode(proxy: ImageProxy) {
        val cb = onCode ?: return
        val plane = proxy.planes[0]
        val w = proxy.width
        val h = proxy.height
        val y = ByteArray(w*h)
        val buffer = plane.buffer.duplicate()
        for (row in 0 until h) {
            buffer.position(row * plane.rowStride)
            buffer.get(y, row * w, w)
        }
        val source = com.google.zxing.PlanarYUVLuminanceSource(y,w,h,0,0,w,h,false)
        val bitmap = com.google.zxing.BinaryBitmap(com.google.zxing.common.HybridBinarizer(source))
        val value = com.google.zxing.qrcode.QRCodeReader().decode(bitmap).text
        if (value.startsWith("SEYRU2.") && value.length <= 200) main.post { if (cb === onCode) endScan(value) }
    }

    fun start(lifecycleOwner: LifecycleOwner, generation: Long) {
        activeGeneration = generation
        val future = ProcessCameraProvider.getInstance(context)
        future.addListener({
            try {
                if (activeGeneration != generation) {
                    return@addListener
                }
                val provider = future.get()
                cameraProvider = provider
                val analysis = ImageAnalysis.Builder()
                    .setTargetResolution(Size(640, 480))
                    .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                    .build()

                analysis.setAnalyzer(executor) { imageProxy ->
                    analyzeFrame(imageProxy, generation)
                }

                val selector = if (scanOnly) CameraSelector.DEFAULT_BACK_CAMERA else CameraSelector.DEFAULT_FRONT_CAMERA
                if (!provider.hasCamera(selector)) {
                    fsm.onBiometricFailure(generation, GuardLossReason.CAMERA_ERROR)
                    return@addListener
                }
                provider.unbindAll()
                provider.bindToLifecycle(
                    lifecycleOwner,
                    selector,
                    analysis,
                )
            } catch (_: Exception) {
                fsm.onBiometricFailure(generation, GuardLossReason.CAMERA_ERROR)
            }
        }, ContextCompat.getMainExecutor(context))
    }

    @androidx.annotation.OptIn(androidx.camera.core.ExperimentalGetImage::class)
    private fun analyzeFrame(imageProxy: ImageProxy, generation: Long) {
        val now = SystemClock.elapsedRealtime()
        if (generation != activeGeneration || now - lastAnalyzedMonoMs < 180L) {
            imageProxy.close()
            return
        }
        val mediaImage = imageProxy.image
        if (mediaImage == null) {
            imageProxy.close()
            return
        }
        lastAnalyzedMonoMs = now
        val rear = scanOnly
        if (onCode != null) runCatching { decode(imageProxy) }
        if (rear) { imageProxy.close(); return }
        val input = InputImage.fromMediaImage(mediaImage, imageProxy.imageInfo.rotationDegrees)
        detector.process(input)
            .addOnSuccessListener { faces ->
                fsm.onFaceCountSample(generation, faces.size)
            }
            .addOnFailureListener {
                fsm.onBiometricFailure(generation, GuardLossReason.CAMERA_ERROR)
            }
            .addOnCompleteListener {
                imageProxy.close()
            }
    }

    fun stop() {
        endScan()
        activeGeneration = -1L
        cameraProvider?.unbindAll()
    }
}
