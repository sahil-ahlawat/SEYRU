package app.seyru.mobile.security

import android.app.Activity
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.Gravity
import android.util.Size
import android.util.TypedValue
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleOwner
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.face.FaceDetection
import com.google.mlkit.vision.face.FaceDetectorOptions
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.LuminanceSource
import com.google.zxing.MultiFormatReader
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer
import java.util.concurrent.Executors

/**
 * On-device camera guard & live QR code scanner.
 * - Front camera face-count analyzer (optional High/Maximum guard; discards frames immediately).
 * - Rear camera live PreviewView dialog for contact QR pairing with gallery-picker action.
 * - Static bitmap decoder for scanning QR codes from gallery images (handles rotation & inversion).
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
    private var scannerOverlay: View? = null
    private val main = Handler(Looper.getMainLooper())
    private var timeoutRunnable: Runnable? = null

    private fun newQrReader(): MultiFormatReader = MultiFormatReader().apply {
        setHints(
            mapOf(
                DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
                DecodeHintType.TRY_HARDER to true,
            ),
        )
    }

    private fun tryDecodeSource(reader: MultiFormatReader, source: LuminanceSource): String? {
        val candidates = listOf(source, source.invert())
        for (candidate in candidates) {
            try {
                val text = reader.decodeWithState(BinaryBitmap(HybridBinarizer(candidate))).text
                if ((text.startsWith("SEYRU2.") || text.startsWith("SEYRU3.")) && text.length <= 220) {
                    return text
                }
            } catch (_: Exception) {
                // Not found in this pass.
            } finally {
                reader.reset()
            }
        }
        return null
    }

    fun scan(
        owner: LifecycleOwner,
        generation: Long,
        rear: Boolean,
        hostActivity: Activity? = null,
        onPickGallery: (() -> Unit)? = null,
        callback: (String) -> Unit,
    ) {
        endScan()
        onCode = callback
        scanOnly = rear
        val timer = Runnable { if (onCode === callback) endScan("") }
        timeoutRunnable = timer
        main.postDelayed(timer, 45000L)
        if (rear) {
            startWithOptionalPreview(owner, generation, hostActivity, onPickGallery, callback)
        }
    }

    fun endScan(value: String = "", invokeCallback: Boolean = true) {
        timeoutRunnable?.let { main.removeCallbacks(it) }
        timeoutRunnable = null
        val cb = onCode
        onCode = null
        main.post {
            scannerOverlay?.let { overlay ->
                runCatching { (overlay.parent as? ViewGroup)?.removeView(overlay) }
            }
            scannerOverlay = null
        }
        if (scanOnly) {
            activeGeneration = -1L
            main.post { runCatching { cameraProvider?.unbindAll() } }
            scanOnly = false
        }
        if (invokeCallback) {
            cb?.invoke(value)
        }
    }

    private fun dp(value: Int): Int =
        TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value.toFloat(),
            context.resources.displayMetrics,
        ).toInt()

    private fun buildScannerOverlay(
        activity: Activity,
        previewView: PreviewView,
        onPickGallery: (() -> Unit)?,
        onCancel: () -> Unit,
    ): View {
        val root = FrameLayout(activity).apply {
            setBackgroundColor(Color.parseColor("#071719"))
            isClickable = true
            isFocusable = true
            isFocusableInTouchMode = true
            setOnKeyListener { _, keyCode, event ->
                if (keyCode == android.view.KeyEvent.KEYCODE_BACK &&
                    event.action == android.view.KeyEvent.ACTION_UP
                ) {
                    onCancel()
                    true
                } else {
                    false
                }
            }
        }

        previewView.scaleType = PreviewView.ScaleType.FILL_CENTER
        previewView.implementationMode = PreviewView.ImplementationMode.COMPATIBLE
        root.addView(
            previewView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )

        // Centered QR reticle frame
        val frameSize = dp(248)
        val reticle = View(activity).apply {
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(24).toFloat()
                setColor(Color.TRANSPARENT)
                setStroke(dp(3), Color.parseColor("#A6F2CE"))
            }
            contentDescription = "QR code scanning frame"
        }
        root.addView(
            reticle,
            FrameLayout.LayoutParams(frameSize, frameSize, Gravity.CENTER),
        )

        // Top prompt banner
        val header = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setBackgroundColor(Color.parseColor("#CC071719"))
            setPadding(dp(20), dp(40), dp(20), dp(18))
        }
        header.addView(
            TextView(activity).apply {
                text = "Scan contact QR code"
                setTextColor(Color.parseColor("#F3FAF7"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
                paint.isFakeBoldText = true
                gravity = Gravity.CENTER
            },
        )
        header.addView(
            TextView(activity).apply {
                text = "Center their code inside the frame, or choose a photo from your gallery."
                setTextColor(Color.parseColor("#B6C9C4"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                gravity = Gravity.CENTER
                setPadding(0, dp(6), 0, 0)
            },
        )
        root.addView(
            header,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.TOP,
            ),
        )

        // Bottom controls
        val footer = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#CC071719"))
            setPadding(dp(22), dp(16), dp(22), dp(34))
        }
        if (onPickGallery != null) {
            val galleryBtn = Button(activity).apply {
                text = "Choose QR from gallery"
                isAllCaps = false
                setTextColor(Color.parseColor("#071719"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
                background = GradientDrawable().apply {
                    shape = GradientDrawable.RECTANGLE
                    cornerRadius = dp(14).toFloat()
                    setColor(Color.parseColor("#A6F2CE"))
                }
                minimumHeight = dp(48)
                setOnClickListener { onPickGallery() }
            }
            footer.addView(
                galleryBtn,
                LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                ).apply { bottomMargin = dp(10) },
            )
        }
        val cancelBtn = Button(activity).apply {
            text = "Cancel"
            isAllCaps = false
            setTextColor(Color.parseColor("#F3FAF7"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(14).toFloat()
                setColor(Color.parseColor("#18363A"))
            }
            minimumHeight = dp(48)
            setOnClickListener { onCancel() }
        }
        footer.addView(
            cancelBtn,
            LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
            ),
        )
        root.addView(
            footer,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM,
            ),
        )

        return root
    }

    private fun startWithOptionalPreview(
        lifecycleOwner: LifecycleOwner,
        generation: Long,
        hostActivity: Activity?,
        onPickGallery: (() -> Unit)?,
        callback: (String) -> Unit,
    ) {
        activeGeneration = generation
        val previewView = if (hostActivity != null && !hostActivity.isFinishing && !hostActivity.isDestroyed) {
            PreviewView(hostActivity)
        } else {
            null
        }
        if (hostActivity != null && previewView != null) {
            main.post {
                if (onCode !== callback || hostActivity.isFinishing || hostActivity.isDestroyed) {
                    return@post
                }
                // Mount directly inside MainActivity's content ViewGroup instead of opening a
                // separate Dialog window so Android never fires onWindowFocusChanged(false) /
                // AppState 'blur' that would lock the app and kill the camera before frame 1.
                val hostRoot = hostActivity.findViewById<ViewGroup>(android.R.id.content) ?: return@post
                scannerOverlay?.let { prev ->
                    runCatching { (prev.parent as? ViewGroup)?.removeView(prev) }
                }
                val overlay = buildScannerOverlay(
                    activity = hostActivity,
                    previewView = previewView,
                    onPickGallery = onPickGallery,
                    onCancel = { endScan("") },
                )
                scannerOverlay = overlay
                hostRoot.addView(
                    overlay,
                    FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT,
                    ),
                )
                overlay.requestFocus()
            }
        }

        val future = ProcessCameraProvider.getInstance(context)
        future.addListener({
            try {
                if (activeGeneration != generation || onCode !== callback) {
                    return@addListener
                }
                val provider = future.get()
                cameraProvider = provider
                val analysis = ImageAnalysis.Builder()
                    .setTargetResolution(Size(1280, 720))
                    .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                    .build()

                analysis.setAnalyzer(executor) { imageProxy ->
                    analyzeFrame(imageProxy, generation)
                }

                val selector = when {
                    provider.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA) -> CameraSelector.DEFAULT_BACK_CAMERA
                    provider.hasCamera(CameraSelector.DEFAULT_FRONT_CAMERA) -> CameraSelector.DEFAULT_FRONT_CAMERA
                    else -> {
                        endScan("")
                        return@addListener
                    }
                }
                provider.unbindAll()
                if (previewView != null) {
                    val preview = Preview.Builder().build().also {
                        it.setSurfaceProvider(previewView.surfaceProvider)
                    }
                    provider.bindToLifecycle(lifecycleOwner, selector, preview, analysis)
                } else {
                    provider.bindToLifecycle(lifecycleOwner, selector, analysis)
                }
            } catch (_: Exception) {
                endScan("")
            }
        }, ContextCompat.getMainExecutor(context))
    }

    private fun decode(proxy: ImageProxy) {
        val cb = onCode ?: return
        val plane = proxy.planes[0]
        val w = proxy.width
        val h = proxy.height
        val y = ByteArray(w * h)
        val buffer = plane.buffer.duplicate()
        for (row in 0 until h) {
            buffer.position(row * plane.rowStride)
            buffer.get(y, row * w, w)
        }
        val reader = newQrReader()
        val rawSource = PlanarYUVLuminanceSource(y, w, h, 0, 0, w, h, false)
        val value = tryDecodeSource(reader, rawSource)
            ?: if (rawSource.isRotateSupported) tryDecodeSource(reader, rawSource.rotateCounterClockwise()) else null
        if (value != null) {
            main.post { if (cb === onCode) endScan(value) }
        }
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

                val selector = CameraSelector.DEFAULT_FRONT_CAMERA
                if (!provider.hasCamera(selector)) {
                    fsm.onBiometricFailure(generation, GuardLossReason.CAMERA_ERROR)
                    return@addListener
                }
                provider.unbindAll()
                provider.bindToLifecycle(lifecycleOwner, selector, analysis)
            } catch (_: Exception) {
                fsm.onBiometricFailure(generation, GuardLossReason.CAMERA_ERROR)
            }
        }, ContextCompat.getMainExecutor(context))
    }

    @androidx.annotation.OptIn(androidx.camera.core.ExperimentalGetImage::class)
    private fun analyzeFrame(imageProxy: ImageProxy, generation: Long) {
        val now = SystemClock.elapsedRealtime()
        val rear = scanOnly
        val intervalMs = if (rear) 120L else 180L
        if (generation != activeGeneration || now - lastAnalyzedMonoMs < intervalMs) {
            imageProxy.close()
            return
        }
        val mediaImage = imageProxy.image
        if (mediaImage == null) {
            imageProxy.close()
            return
        }
        lastAnalyzedMonoMs = now
        if (onCode != null) {
            runCatching { decode(imageProxy) }
        }
        if (rear) {
            imageProxy.close()
            return
        }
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
        endScan("")
        activeGeneration = -1L
        runCatching { cameraProvider?.unbindAll() }
    }

    companion object {
        /**
         * Safely decodes a Seyru QR ticket from any gallery image URI without requiring broad
         * storage/media permissions. Downsamples oversized images and tries normal, inverted,
         * and rotated passes.
         */
        fun decodeQrFromUri(context: Context, uri: Uri): String? {
            return runCatching {
                val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                context.contentResolver.openInputStream(uri)?.use { stream ->
                    BitmapFactory.decodeStream(stream, null, bounds)
                }
                if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
                var sample = 1
                while (maxOf(bounds.outWidth, bounds.outHeight) / sample > 1600) {
                    sample *= 2
                }
                val opts = BitmapFactory.Options().apply { inSampleSize = sample }
                val decoded = context.contentResolver.openInputStream(uri)?.use { stream ->
                    BitmapFactory.decodeStream(stream, null, opts)
                } ?: return null
                try {
                    decodeQrFromBitmap(decoded)
                } finally {
                    decoded.recycle()
                }
            }.getOrNull()
        }

        private fun decodeQrFromBitmap(base: Bitmap): String? {
            val reader = MultiFormatReader().apply {
                setHints(
                    mapOf(
                        DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
                        DecodeHintType.TRY_HARDER to true,
                    ),
                )
            }
            val angles = listOf(0f, 90f, 180f, 270f)
            for (angle in angles) {
                val bmp = if (angle == 0f) {
                    base
                } else {
                    val matrix = Matrix().apply { postRotate(angle) }
                    Bitmap.createBitmap(base, 0, 0, base.width, base.height, matrix, true)
                }
                try {
                    val pixels = IntArray(bmp.width * bmp.height)
                    bmp.getPixels(pixels, 0, bmp.width, 0, 0, bmp.width, bmp.height)
                    val source = RGBLuminanceSource(bmp.width, bmp.height, pixels)
                    for (candidate in listOf(source, source.invert())) {
                        try {
                            val text = reader.decodeWithState(BinaryBitmap(HybridBinarizer(candidate))).text
                            if ((text.startsWith("SEYRU2.") || text.startsWith("SEYRU3.")) && text.length <= 220) {
                                return text
                            }
                        } catch (_: Exception) {
                            // Try next candidate
                        } finally {
                            reader.reset()
                        }
                    }
                } finally {
                    if (bmp !== base) bmp.recycle()
                }
            }
            return null
        }
    }
}
