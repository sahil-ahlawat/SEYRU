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
                    .setTargetResolution(Size(320, 240))
                    .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                    .build()

                analysis.setAnalyzer(executor) { imageProxy ->
                    analyzeFrame(imageProxy, generation)
                }

                provider.unbindAll()
                provider.bindToLifecycle(
                    lifecycleOwner,
                    CameraSelector.DEFAULT_FRONT_CAMERA,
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
        activeGeneration = -1L
        cameraProvider?.unbindAll()
    }
}
