package app.seyru.mobile.bridge

import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.LifecycleOwner
import app.seyru.mobile.MainActivity
import app.seyru.mobile.security.*
import app.seyru.mobile.storage.MessageRow
import app.seyru.mobile.storage.SeyruDatabase
import com.facebook.react.bridge.*
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.json.JSONObject
import java.security.MessageDigest
import java.security.SecureRandom
import java.time.Instant
import java.time.format.DateTimeFormatter
import java.util.Base64
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

class SeyruSecurityModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "SeyruSecurityModule"

    private val profile = reactContext.getSharedPreferences("seyru_profile_v1", android.content.Context.MODE_PRIVATE)
    private val keystore = SeyruKeystoreManager(reactContext)
    private val database = SeyruDatabase(reactContext)
    private val signalEngine = SeyruSignalEngine(database)
    private val handler = Handler(Looper.getMainLooper())
    private val activeCalls = ConcurrentHashMap<String, WritableMap>()
    private val activeRecordings = ConcurrentHashMap<String, String>()
    private val activeMediaViews = ConcurrentHashMap<String, ByteArray>()
    private val volatileMaxMessages = ConcurrentHashMap<String, MutableList<Pair<MessageRow, String>>>()
    private val volatileReplayIds = ConcurrentHashMap.newKeySet<String>()
    private val deliveryToHandleMap = ConcurrentHashMap<String, Pair<String, Boolean>>()
    private val activeLiveRoutes = ConcurrentHashMap.newKeySet<String>()

    @Volatile
    private var transientMasterKey: ByteArray? = null

    val fsm: SeyruViewerGuardFSM = SeyruViewerGuardFSM(
        clockMs = { SystemClock.elapsedRealtime() },
        onStateChanged = { snap -> emitGuardSnapshot(snap) },
        onPurgeSensitiveState = {
            transientMasterKey?.fill(0)
            transientMasterKey = null
            linkKeys?.fill(0)
            linkKeys = null
            signalEngine.clearMemory()
            volatileMaxMessages.clear()
            volatileReplayIds.clear()
            deliveryToHandleMap.clear()
            activeLiveRoutes.clear()
            clearLive()
            activeMediaViews.values.forEach { it.fill(0) }
            activeMediaViews.clear()
            if (camera.isInitialized()) handler.post { cameraGuard.stop() }
            (currentActivity as? MainActivity)?.setPrivacyCoverVisible(true)
        },
    )

    private val camera: Lazy<SeyruCameraGuard> = lazy { SeyruCameraGuard(reactContext, fsm) }
    private val cameraGuard: SeyruCameraGuard get() = camera.value

    // Native-only attachment bytes. Each sealed cache entry binds its route, ID and expiry.
    private data class Parcel(val info: JSONObject, val bytes: ByteArray)
    private val filesRoot get() = java.io.File(reactContext.cacheDir, "live-v1")
    private val ram = ConcurrentHashMap<String, Parcel>()
    private var sending: Parcel? = null
    private var partial: Parcel? = null
    private var expected = -1
    private var offset = 0
    private var selected: Pair<String, android.net.Uri>? = null
    private var chooser: Pair<String, Promise>? = null
    private var qrPickerPromise: Promise? = null
    @Volatile private var pendingQrTicket: Pair<String, Long>? = null
    private var profilePickerPromise: Promise? = null
    @Volatile private var pendingProfilePhoto: Pair<String, Long>? = null
    private var preview: android.app.Dialog? = null
    private val part = 16384
    private fun clearLive() {
        ram.clear()
        sending = null
        partial = null
        expected = -1
        handler.post { preview?.dismiss(); preview = null }
    }
    private fun allowedMedia(route: String, key: ByteArray): String {
        val c = database.listContacts().first { it.routeId == route }
        require(c.verified && !c.identityChanged && !c.blocked)
        val caps = requireNotNull(signalEngine.loadRouteCaps(key, route))
        val modes = listOf(c.strictestMode, caps.mode, fsm.snapshot().mode.name.lowercase(java.util.Locale.ROOT))
        if ("maximum" in modes) {
            require(activeLiveRoutes.contains(route))
            return "maximum"
        }
        return if ("high" in modes) "high" else "standard"
    }
    private fun fileId(id: String): java.io.File {
        require(id.matches(Regex("[a-f0-9]{32}")))
        return java.io.File(filesRoot, id)
    }
    private fun persist(p: Parcel, key: ByteArray) {
        val meta = p.info
        val id = meta.getString("id")
        val path = fileId(id)
        if (meta.getString("mode") == "maximum") {
            require(ram.size < 6 || ram.containsKey(id))
            ram[id] = p
            return
        }
        filesRoot.mkdirs()
        val all = filesRoot.listFiles().orEmpty()
        require(all.size < 32 || path.exists())
        require(all.sumOf { it.length() } - path.length() + p.bytes.size <= 48L * 1024 * 1024)
        val plain = meta.toString().toByteArray() + byteArrayOf(10) + p.bytes
        val (cipher, iv) = database.sealBytes(key, plain)
        val atomic = android.util.AtomicFile(path)
        val stream = atomic.startWrite()
        try {
            stream.write(iv.size)
            stream.write(iv)
            stream.write(cipher)
            atomic.finishWrite(stream)
        } catch (e: Exception) {
            atomic.failWrite(stream)
            throw e
        }
    }
    private fun loadParcel(id: String, key: ByteArray): Parcel {
        val path = fileId(id)
        val p = ram[id] ?: run {
            val raw = android.util.AtomicFile(path).readFully()
            val n = raw.first().toInt() + 1
            val plain = database.unsealBytes(key, raw.copyOfRange(n, raw.size), raw.copyOfRange(1,n))
            val cut = plain.indexOf(10.toByte())
            Parcel(JSONObject(String(plain, 0, cut, Charsets.UTF_8)), plain.copyOfRange(cut + 1, plain.size))
        }
        require(p.info.getString("id") == id)
        return p
    }
    private fun discard(id: String) {
        ram.remove(id)
        fileId(id).delete()
        if (sending?.info?.getString("id") == id) sending = null
        if (partial?.info?.getString("id") == id) { partial = null; expected = -1 }
    }
    private fun sweep(key: ByteArray, route: String, mode: String, erase: Boolean): String {
        val rows = org.json.JSONArray()
        val ids = filesRoot.listFiles().orEmpty().map { it.name } + ram.keys.toList()
        for (id in ids) {
            if (!id.matches(Regex("[a-f0-9]{32}"))) continue
            val m = runCatching { loadParcel(id, key).info }.getOrNull() ?: continue
            val same = m.getString("route") == route
            if (m.getLong("until") <= System.currentTimeMillis() || (erase && same) || (same && m.optBoolean("draft"))) discard(id)
            else if (same && m.getString("mode") == mode && !m.optBoolean("draft")) rows.put(m)
        }
        return rows.toString()
    }
    private fun parcelFor(id: String, route: String, mode: String, key: ByteArray): Parcel {
        val p = sending?.takeIf { it.info.getString("id") == id } ?: loadParcel(id, key)
        require(p.info.getString("route") == route && p.info.getString("mode") == mode)
        require(p.info.getLong("until") > System.currentTimeMillis())
        return p
    }
    private fun mediaBody(route: String, text: String, key: ByteArray, incoming: Boolean, live: Boolean): String {
        val mode = allowedMedia(route, key)
        val f = JSONObject(text)
        val id = f.getString("id")
        fileId(id)
        if (f.getString("t") != "data") {
            require(!f.has("bytes") && text.length <= 512)
            return text
        }
        val i = f.getInt("i")
        require(i in 0..511)
        val start = i * part
        if (!incoming) {
            val p = parcelFor(id, route, mode, key)
            require(p.info.getBoolean("out") && !p.info.optBoolean("draft") && start < p.bytes.size)
            sending = p
            val chunk = p.bytes.copyOfRange(start, minOf(start + part, p.bytes.size))
            return f.put("bytes", Base64.getEncoder().encodeToString(chunk)).toString()
        }
        val p = requireNotNull(partial)
        require(live && expected == i && offset == start && p.info.getString("id") == id)
        require(p.info.getString("route") == route && p.info.getString("mode") == mode)
        require(p.info.getLong("until") > System.currentTimeMillis())
        val chunk = Base64.getDecoder().decode(f.getString("bytes"))
        require(chunk.size == minOf(part, p.bytes.size - start))
        chunk.copyInto(p.bytes, start)
        offset += chunk.size
        expected = -1
        return JSONObject().put("t","data").put("i",i).put("id",id).toString()
    }

    init {
        reactContext.addActivityEventListener(object : BaseActivityEventListener() {
            override fun onActivityResult(activity: android.app.Activity, requestCode: Int, resultCode: Int, data: android.content.Intent?) {
                if (requestCode == 6734) {
                    val promise = profilePickerPromise
                    profilePickerPromise = null
                    val uri = data?.data
                    if (resultCode != android.app.Activity.RESULT_OK || uri == null) {
                        promise?.resolve("")
                        return
                    }
                    Thread {
                        val encoded = encodeProfilePhotoFromUri(uri) ?: ""
                        if (encoded.isNotEmpty()) {
                            pendingProfilePhoto = encoded to (System.currentTimeMillis() + 120_000L)
                        }
                        promise?.resolve(encoded)
                    }.start()
                    return
                }
                if (requestCode == 6733) {
                    val promise = qrPickerPromise
                    qrPickerPromise = null
                    val uri = data?.data
                    if (resultCode != android.app.Activity.RESULT_OK || uri == null) {
                        promise?.resolve("")
                        return
                    }
                    Thread {
                        val decoded = SeyruCameraGuard.decodeQrFromUri(reactContext, uri) ?: ""
                        if (decoded.isNotEmpty()) {
                            pendingQrTicket = decoded to (System.currentTimeMillis() + 120_000L)
                        }
                        promise?.resolve(decoded)
                    }.start()
                    return
                }
                if (requestCode != 6732) return
                val request = chooser ?: return
                chooser = null
                val uri = data?.data
                if (resultCode == android.app.Activity.RESULT_OK && uri?.scheme == "content") {
                    selected = request.first to uri
                }
                request.second.resolve("")
            }
        })
    }

    private fun showPicture(p: Parcel, generation: Double) {
        val bounds = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
        android.graphics.BitmapFactory.decodeByteArray(p.bytes, 0, p.bytes.size, bounds)
        require(bounds.outWidth in 1..16000 && bounds.outHeight in 1..16000)
        bounds.inJustDecodeBounds = false
        while (maxOf(bounds.outWidth, bounds.outHeight) / bounds.inSampleSize.coerceAtLeast(1) > 2048) {
            bounds.inSampleSize = bounds.inSampleSize.coerceAtLeast(1) * 2
        }
        val pic = requireNotNull(android.graphics.BitmapFactory.decodeByteArray(p.bytes,0,p.bytes.size,bounds))
        handler.post {
            val a = currentActivity ?: return@post
            if (!fsm.isVisible(generation.toLong()) || a.isFinishing) return@post
            val d = android.app.Dialog(a, android.R.style.Theme_Black_NoTitleBar_Fullscreen)
            d.window?.addFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE)
            d.setContentView(android.widget.ImageView(a).apply {
                setImageBitmap(pic)
                contentDescription = "Photo. Tap to close"
                setOnClickListener { d.dismiss() }
            })
            preview?.dismiss()
            preview = d
            d.show()
            handler.postDelayed({ d.dismiss() }, if (p.info.getBoolean("once")) 10000L else 60000L)
        }
    }

    private fun encodeProfilePhotoFromUri(uri: android.net.Uri): String? {
        return runCatching {
            val cr = reactContext.contentResolver
            val bounds = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
            cr.openInputStream(uri)?.use { android.graphics.BitmapFactory.decodeStream(it, null, bounds) }
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
            var sample = 1
            while (maxOf(bounds.outWidth, bounds.outHeight) / sample > 1024) {
                sample *= 2
            }
            val decoded = cr.openInputStream(uri)?.use {
                android.graphics.BitmapFactory.decodeStream(it, null, android.graphics.BitmapFactory.Options().apply { inSampleSize = sample })
            } ?: return null
            try {
                val side = minOf(decoded.width, decoded.height)
                val cropX = (decoded.width - side) / 2
                val cropY = (decoded.height - side) / 2
                val square = android.graphics.Bitmap.createBitmap(decoded, cropX, cropY, side, side)
                val targetSize = minOf(256, side)
                val scaled = android.graphics.Bitmap.createScaledBitmap(square, targetSize, targetSize, true)
                try {
                    val out = java.io.ByteArrayOutputStream()
                    var quality = 78
                    scaled.compress(android.graphics.Bitmap.CompressFormat.JPEG, quality, out)
                    while (out.size() > 30_000 && quality > 35) {
                        quality -= 10
                        out.reset()
                        scaled.compress(android.graphics.Bitmap.CompressFormat.JPEG, quality, out)
                    }
                    "data:image/jpeg;base64," + Base64.getEncoder().encodeToString(out.toByteArray())
                } finally {
                    if (scaled !== square) scaled.recycle()
                    if (square !== decoded) square.recycle()
                }
            } finally {
                decoded.recycle()
            }
        }.getOrNull()
    }

    private fun isValidProfilePhotoDataUri(uri: String): Boolean {
        if (uri.isEmpty()) return true
        if (uri.length > 48_000) return false
        return uri.startsWith("data:image/jpeg;base64,") || uri.startsWith("data:image/png;base64,")
    }

    @ReactMethod
    fun profileVault(op: String, payload: String, generation: Double, promise: Promise) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        try {
            when (op) {
                "get" -> {
                    val raw = database.getUnsealedSignalState(key, "my_profile_v1")
                    if (raw == null) {
                        promise.resolve(
                            JSONObject()
                                .put("displayName", "")
                                .put("photoDataUri", "")
                                .put("shareName", true)
                                .put("sharePhoto", true)
                                .toString(),
                        )
                    } else {
                        promise.resolve(String(raw, Charsets.UTF_8))
                    }
                }
                "save" -> {
                    val obj = JSONObject(payload)
                    val name = obj.optString("displayName", "").trim().take(48)
                    val photo = obj.optString("photoDataUri", "")
                    require(isValidProfilePhotoDataUri(photo))
                    val shareName = obj.optBoolean("shareName", true)
                    val sharePhoto = obj.optBoolean("sharePhoto", true)
                    val saved = JSONObject()
                        .put("displayName", name)
                        .put("photoDataUri", photo)
                        .put("shareName", shareName)
                        .put("sharePhoto", sharePhoto)
                        .toString()
                    database.putSealedSignalState(key, "my_profile_v1", saved.toByteArray(Charsets.UTF_8))
                    promise.resolve(saved)
                }
                "pickPhoto" -> {
                    handler.post {
                        val activity = currentActivity
                        if (activity == null || activity.isFinishing || activity.isDestroyed) {
                            promise.resolve("")
                            return@post
                        }
                        profilePickerPromise?.resolve("")
                        profilePickerPromise = promise
                        val intent = android.content.Intent(android.content.Intent.ACTION_OPEN_DOCUMENT)
                            .addCategory(android.content.Intent.CATEGORY_OPENABLE)
                            .setType("image/*")
                        runCatching { activity.startActivityForResult(intent, 6734) }
                            .onFailure {
                                profilePickerPromise = null
                                promise.reject("PICKER_UNAVAILABLE", "Could not open your photo gallery.")
                            }
                    }
                }
                "claimPhoto" -> {
                    val saved = pendingProfilePhoto
                    pendingProfilePhoto = null
                    if (saved != null && saved.second > System.currentTimeMillis()) {
                        promise.resolve(saved.first)
                    } else {
                        promise.resolve("")
                    }
                }
                else -> promise.reject("INVALID_OP", "Unsupported profile operation")
            }
        } catch (_: Exception) {
            promise.reject("PROFILE_ERROR", "Unable to update profile")
        }
    }

    @ReactMethod
    fun mediaVault(op: String, payload: String, generation: Double, promise: Promise) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        try {
            val args = JSONObject(payload)
            val route = args.getString("route")
            val mode = allowedMedia(route, key)
            val m = args.optJSONObject("item") ?: JSONObject()
            val id = m.optString("id")
            var result = ""
            when (op) {
                "mode" -> result = mode
                "list" -> result = sweep(key, route, mode, false)
                "pick" -> {
                    require(chooser == null)
                    val activity = requireNotNull(currentActivity)
                    val intent = android.content.Intent(android.content.Intent.ACTION_OPEN_DOCUMENT)
                        .addCategory(android.content.Intent.CATEGORY_OPENABLE).setType("*/*")
                    chooser = route to promise
                    activity.startActivityForResult(intent, 6732)
                    return
                }
                "claim" -> {
                    val choice = selected
                    if (choice != null && choice.first == route) {
                        selected = null
                        val cr = reactContext.contentResolver
                        val ext = cr.query(choice.second, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
                            if (it.moveToFirst()) it.getString(0).substringAfterLast('.').lowercase(java.util.Locale.ROOT) else ""
                        } ?: ""
                        require(ext in listOf("jpg","jpeg","png","mp4","mov","m4a","mp3","pdf","docx","xlsx","pptx"))
                        val limit = if (mode == "maximum") 2097152 else 8388608
                        val bytes = requireNotNull(cr.openInputStream(choice.second)).use { source ->
                            val out = java.io.ByteArrayOutputStream()
                            val buf = ByteArray(part)
                            while (true) {
                                val n = source.read(buf)
                                if (n <= 0) break
                                require(out.size() + n <= limit)
                                out.write(buf,0,n)
                            }
                            out.toByteArray()
                        }
                        require(bytes.isNotEmpty() && fsm.isVisible(generation.toLong()))
                        m.put("id", UUID.randomUUID().toString().replace("-","")).put("route",route)
                            .put("mode", mode).put("out",true).put("draft",true).put("once",false)
                            .put("ext",ext).put("size",bytes.size)
                        persist(Parcel(m,bytes),key)
                        result = m.toString()
                    }
                }
                "store" -> {
                    require(m.getString("mode") == mode)
                    m.put("route",route)
                    val bytes = if (m.getBoolean("out")) {
                        val p = parcelFor(id,route,mode,key)
                        require(p.info.getBoolean("out"))
                        p.bytes
                    } else {
                        require(!fileId(id).exists() && !ram.containsKey(id))
                        byteArrayOf()
                    }
                    persist(Parcel(m,bytes),key)
                }
                "expect" -> {
                    val i = args.getInt("index")
                    if (i == 0) {
                        val p = parcelFor(id,route,mode,key)
                        require(!p.info.getBoolean("out") && !p.info.optBoolean("complete"))
                        val size = p.info.getInt("size")
                        require(size in 1..8388608)
                        partial = Parcel(p.info, ByteArray(size))
                        offset = 0
                    }
                    require(partial?.info?.getString("id") == id && i * part == offset)
                    expected = i
                }
                "complete" -> {
                    val p = requireNotNull(partial)
                    require(offset == p.bytes.size && p.info.getString("route") == route && p.info.getString("id") == id)
                    p.info.put("complete",true)
                    persist(p,key)
                    partial = null
                }
                "open" -> {
                    val p = parcelFor(id,route,mode,key)
                    require(p.info.optBoolean("complete"))
                    val ext = p.info.getString("ext")
                    if (ext in listOf("jpg","jpeg","png")) {
                        showPicture(p,generation)
                        if (p.info.getBoolean("once")) discard(id)
                    } else {
                        require(!p.info.getBoolean("once"))
                        if (android.os.Build.VERSION.SDK_INT >= 29) {
                            val cr = reactContext.contentResolver
                            val values = android.content.ContentValues().apply {
                                put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, "Seyru-${id.take(8)}.$ext")
                                put(android.provider.MediaStore.MediaColumns.MIME_TYPE, "application/octet-stream")
                                put(android.provider.MediaStore.MediaColumns.IS_PENDING, 1)
                            }
                            val dest = requireNotNull(cr.insert(android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI, values))
                            try {
                                requireNotNull(cr.openOutputStream(dest)).use { it.write(p.bytes) }
                                values.clear()
                                values.put(android.provider.MediaStore.MediaColumns.IS_PENDING, 0)
                                require(cr.update(dest, values, null, null) == 1)
                            } catch (e: Exception) {
                                cr.delete(dest,null,null)
                                throw e
                            }
                            promise.resolve("saved")
                            return
                        }
                        val intent = android.content.Intent(android.content.Intent.ACTION_CREATE_DOCUMENT)
                            .addCategory(android.content.Intent.CATEGORY_OPENABLE).setType("application/octet-stream")
                            .putExtra(android.content.Intent.EXTRA_TITLE,"Seyru.$ext")
                        require(chooser == null)
                        chooser = "save:$route:$id" to promise
                        requireNotNull(currentActivity).startActivityForResult(intent,6732)
                        return
                    }
                }
                "export" -> {
                    val pick = selected
                    if (pick != null && pick.first == "save:$route:$id") {
                        selected = null
                        val p = parcelFor(id,route,mode,key)
                        require(p.info.optBoolean("complete") && !p.info.getBoolean("once"))
                        requireNotNull(reactContext.contentResolver.openOutputStream(pick.second)).use { it.write(p.bytes) }
                    }
                }
                "drop" -> {
                    val p = runCatching { loadParcel(id,key) }.getOrNull()
                    if (p != null && p.info.getString("route") == route) discard(id)
                }
                else -> error("Unknown file action")
            }
            promise.resolve(result)
        } catch (_: Exception) {
            promise.reject("MEDIA_UNAVAILABLE", "File unavailable or unsupported")
        }
    }

    private var linkKeys: ByteArray? = null
    private var linkGeneration = -1.0

    @ReactMethod
    fun webCompanion(op: String, payload: String, generation: Double, promise: Promise) {
        if (op == "clear") {
            linkKeys?.fill(0)
            linkKeys = null
            promise.resolve("")
            return
        }
        if (requireUnlockedMasterKey(generation, promise) == null) return
        try {
            require(fsm.snapshot().mode == ProtectionMode.STANDARD && payload.length <= 16384)
            val enc = Base64.getEncoder()
            if (op == "begin") {
                val room = payload.substringBefore('.')
                require(room.matches(Regex("[0-9a-f]{32}")))
                val raw = Base64.getUrlDecoder().decode(payload.substringAfter('.'))
                require(raw.size == 65 && raw[0].toInt() == 4)
                val gen = java.security.KeyPairGenerator.getInstance("EC")
                gen.initialize(java.security.spec.ECGenParameterSpec("secp256r1"))
                val pair = gen.generateKeyPair()
                val pub = pair.public as java.security.interfaces.ECPublicKey
                val point = java.security.spec.ECPoint(java.math.BigInteger(1, raw.copyOfRange(1,33)),java.math.BigInteger(1,raw.copyOfRange(33,65)))
                val peer = java.security.KeyFactory.getInstance("EC").generatePublic(java.security.spec.ECPublicKeySpec(point,pub.params))
                val kex = javax.crypto.KeyAgreement.getInstance("ECDH")
                kex.init(pair.private)
                kex.doPhase(peer,true)
                val mac = javax.crypto.Mac.getInstance("HmacSHA256")
                mac.init(javax.crypto.spec.SecretKeySpec(room.toByteArray(),"HmacSHA256"))
                val prk = mac.doFinal(kex.generateSecret())
                mac.init(javax.crypto.spec.SecretKeySpec(prk,"HmacSHA256"))
                var previous = byteArrayOf()
                val result = ByteArray(96)
                for (i in 1..3) {
                    previous = mac.doFinal(previous + "seyru-companion-v1".toByteArray() + i.toByte())
                    previous.copyInto(result,(i-1)*32)
                }
                linkKeys?.fill(0)
                linkKeys = result
                linkGeneration = generation
                val code = result.copyOfRange(64,68).joinToString("") { "%02X".format(it.toInt() and 255) }
                val der = pub.encoded
                promise.resolve(enc.encodeToString(der.copyOfRange(der.size-65,der.size)) + "." + code)
                return
            }
            val keys = requireNotNull(linkKeys)
            require(generation == linkGeneration)
            val aes = javax.crypto.Cipher.getInstance("AES/GCM/NoPadding")
            if (op == "seal") {
                aes.init(javax.crypto.Cipher.ENCRYPT_MODE,javax.crypto.spec.SecretKeySpec(keys,0,32,"AES"))
                require(aes.iv.size == 12)
                promise.resolve(enc.encodeToString(aes.iv + aes.doFinal(payload.toByteArray())))
            } else {
                require(op == "open")
                val packet = Base64.getDecoder().decode(payload)
                require(packet.size >= 28)
                aes.init(javax.crypto.Cipher.DECRYPT_MODE,javax.crypto.spec.SecretKeySpec(keys,32,32,"AES"),javax.crypto.spec.GCMParameterSpec(128,packet,0,12))
                promise.resolve(String(aes.doFinal(packet,12,packet.size-12), Charsets.UTF_8))
            }
        } catch (_: Exception) {
            promise.reject("LINK_FAILED","Browser link unavailable")
        }
    }

    @ReactMethod
    fun confirmGuardFrame(generation: Double, state: String, promise: Promise) {
        handler.post {
            val activity = currentActivity as? MainActivity
            val current = fsm.snapshot()
            val ready = activity?.hasWindowFocus() == true && current.sessionGeneration.toDouble() == generation && current.state.name == state
            if (ready) activity?.setPrivacyCoverVisible(false)
            promise.resolve(ready)
        }
    }

    @ReactMethod
    fun requestMediaPermission(kind: String, promise: Promise) {
        val permission = when (kind) {
            "camera" -> android.Manifest.permission.CAMERA
            "microphone" -> android.Manifest.permission.RECORD_AUDIO
            "notifications" -> if (android.os.Build.VERSION.SDK_INT >= 33) android.Manifest.permission.POST_NOTIFICATIONS else return promise.resolve(true)
            else -> return promise.reject("INVALID_PERMISSION", "Unsupported permission")
        }
        handler.post {
            val activity = currentActivity as? MainActivity
            if (activity == null || activity.isFinishing || activity.isDestroyed) {
                promise.reject("NO_ACTIVITY", "Reopen Seyru to request access")
            } else if (activity.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED) {
                promise.resolve(true)
            } else {
                try {
                    val code = when (kind) { "camera" -> 8121; "microphone" -> 8122; else -> 8123 }
                    activity.requestPermissions(arrayOf(permission), code, object : com.facebook.react.modules.core.PermissionListener {
                        override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<String>, grantResults: IntArray): Boolean {
                            if (requestCode != code) return false
                            promise.resolve(activity.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED)
                            return true
                        }
                    })
                } catch (e: Exception) {
                    promise.reject("PERMISSION_FAILED", "Unable to show permission prompt", e)
                }
            }
        }
    }

    private val watchdogRunnable = object : Runnable {
        override fun run() {
            fsm.tickWatchdog()
            handler.postDelayed(this, 100L)
        }
    }

    init {
        handler.postDelayed(watchdogRunnable, 100L)
    }

    private fun emitGuardSnapshot(snap: GuardSnapshot) {
        if (snap.state == GuardState.VISIBLE) profile.edit().putString("mode", snap.mode.name).apply()
        if (!reactContext.hasActiveReactInstance()) return
        reactContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit("SeyruGuardStateChanged", snapshotToWritableMap(snap))
    }

    private fun snapshotToWritableMap(snap: GuardSnapshot): WritableMap {
        return Arguments.createMap().apply {
            putString("state", snap.state.name)
            putString("mode", snap.mode.name.lowercase())
            putDouble("sessionGeneration", snap.sessionGeneration.toDouble())
            putString("lastReason", snap.lastReason.name.lowercase())
            putDouble("lastFrameAgeMs", snap.lastFrameAgeMs.toDouble())
            putDouble("maximumRemainingMs", snap.maximumRemainingMs.toDouble())
            putDouble("noFaceRemainingMs", snap.noFaceRemainingMs.toDouble())
        }
    }

    private fun requireUnlockedMasterKey(generation: Double, promise: Promise): ByteArray? {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session is locked or stale")
            return null
        }
        val key = transientMasterKey
        if (key == null) {
            promise.reject("KEY_UNAVAILABLE", "Master wrapping key is not unwrapped")
            return null
        }
        return key
    }

    @ReactMethod
    fun getCapabilities(promise: Promise) {
        val bio = keystore.checkCapabilities()
        val hasFrontCam = reactContext.packageManager
            .hasSystemFeature(PackageManager.FEATURE_CAMERA_FRONT)
        val hasCamPerm = reactContext.checkSelfPermission(android.Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED
        val hasMicPerm = reactContext.checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
        val map = Arguments.createMap().apply {
            putBoolean("biometricAvailable", bio.available)
            putBoolean("biometricEnrolled", bio.enrolled)
            putBoolean("biometricStrong", bio.strong)
            putBoolean("deviceLockEnrolled", bio.deviceLockEnrolled)
            putString("biometricKind", bio.kind)
            putString("biometricDisplayName", bio.displayName)
            putBoolean("frontCameraAvailable", hasFrontCam)
            putBoolean("cameraPermissionGranted", hasCamPerm)
            putBoolean("micPermissionGranted", hasMicPerm)
            putBoolean("notificationPermissionGranted", androidx.core.app.NotificationManagerCompat.from(reactContext).areNotificationsEnabled())
            putBoolean("captureProtectionSupported", true)
            putBoolean("integrityRiskSignal", false)
            putBoolean("auditedProtocolLinked", try { SeyruCryptoProvider.isAuditedSignalLinked() } catch (_: LinkageError) { false })
        }
        promise.resolve(map)
    }

    @ReactMethod
    fun getGuardSnapshot(promise: Promise) {
        val saved = profile.getString("mode", null)
        if (saved != null && fsm.snapshot().lastReason == GuardLossReason.INITIAL && fsm.snapshot().state == GuardState.LOCKED) {
            fsm.setMode(ProtectionMode.values().firstOrNull { it.name == saved } ?: ProtectionMode.STANDARD)
        }
        promise.resolve(snapshotToWritableMap(fsm.snapshot()).apply { putBoolean("profileReady", saved != null) })
    }

    @ReactMethod
    fun initializeIdentity(modeStr: String, acceptedTermsVersion: String, promise: Promise) {
        if (profile.contains("mode")) {
            promise.reject("ALREADY_SET_UP", "Unlock your existing profile")
            return
        }
        val mode = when (modeStr) {
            "high" -> ProtectionMode.HIGH
            "maximum" -> ProtectionMode.MAXIMUM
            else -> ProtectionMode.STANDARD
        }
        fsm.setMode(mode)
        requestUnlockInternal(forSettingsOnly = false, promise = promise)
    }

    @ReactMethod
    fun requestUnlock(generation: Double, promise: Promise) {
        requestUnlockInternal(forSettingsOnly = false, promise = promise)
    }

    @ReactMethod
    fun switchToStandardMode(promise: Promise) {
        // Safe camera-free fallback: requires hardware biometric auth before switching to STANDARD.
        fsm.setMode(ProtectionMode.STANDARD)
        requestUnlockInternal(forSettingsOnly = false, promise = promise)
    }

    @ReactMethod
    fun requestSettingsUnlock(generation: Double, promise: Promise) {
        val activity = currentActivity as? FragmentActivity
        if (activity == null) {
            promise.reject("NO_ACTIVITY", "Foreground activity unavailable")
            return
        }
        val gen = fsm.beginBiometricAuth()
        activity.runOnUiThread {
            keystore.authenticateAndUnwrapMasterKey(
                activity = activity,
                title = "Unlock Privacy Settings",
                subtitle = "Authenticate to inspect privacy settings",
                onSuccess = { key ->
                    key.fill(0)
                    val ok = fsm.onBiometricSuccess(gen, nowForSettingsOnly = true)
                    promise.resolve(
                        Arguments.createMap().apply {
                            putBoolean("authorized", ok)
                            putDouble("generation", fsm.snapshot().sessionGeneration.toDouble())
                        },
                    )
                },
                onError = { msg, lockout ->
                    fsm.onBiometricFailure(gen)
                    promise.reject(if (lockout) "BIOMETRIC_LOCKOUT" else "AUTH_FAILED", msg)
                },
            )
        }
    }

    private fun requestUnlockInternal(forSettingsOnly: Boolean, promise: Promise) {
        val activity = currentActivity as? FragmentActivity
        if (activity == null) {
            promise.reject("NO_ACTIVITY", "Foreground activity unavailable")
            return
        }
        val gen = fsm.beginBiometricAuth()
        activity.runOnUiThread {
            keystore.authenticateAndUnwrapMasterKey(
                activity = activity,
                title = "Unlock Seyru",
                subtitle = "Confirm your device lock to access conversations",
                onSuccess = { key ->
                    if (!fsm.onBiometricSuccess(gen, nowForSettingsOnly = forSettingsOnly)) {
                        key.fill(0)
                        promise.reject("STALE_SESSION", "Please unlock again")
                        return@authenticateAndUnwrapMasterKey
                    }
                    transientMasterKey = key
                    val snap = fsm.snapshot()
                    if (snap.state == GuardState.CHECKING && activity is LifecycleOwner) {
                        try {
                            cameraGuard.start(activity, snap.sessionGeneration)
                        } catch (_: Exception) {
                            fsm.onBiometricFailure(gen, GuardLossReason.CAMERA_ERROR)
                            promise.reject("CAMERA_ERROR", "Camera unavailable. Check permissions and retry.")
                            return@authenticateAndUnwrapMasterKey
                        }
                    }
                    promise.resolve(snapshotToWritableMap(snap))
                },
                onError = { msg, lockout ->
                    fsm.onBiometricFailure(gen)
                    promise.reject(if (lockout) "BIOMETRIC_LOCKOUT" else "AUTH_FAILED", msg)
                },
            )
        }
    }

    @ReactMethod
    fun lockNow(reason: String, promise: Promise) {
        val snap = fsm.lock(GuardLossReason.USER_LOCK)
        promise.resolve(snapshotToWritableMap(snap))
    }

    @ReactMethod
    fun setProtectionMode(modeStr: String, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Must be unlocked to change protection mode")
            return
        }
        val mode = when (modeStr) {
            "high" -> ProtectionMode.HIGH
            "maximum" -> ProtectionMode.MAXIMUM
            else -> ProtectionMode.STANDARD
        }
        profile.edit().putString("mode", mode.name).apply()
        fsm.setMode(mode)
        promise.resolve(snapshotToWritableMap(fsm.snapshot()))
    }

    @ReactMethod
    fun listContacts(generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        database.sweepExpired(System.currentTimeMillis())
        val arr = Arguments.createArray()
        val master = transientMasterKey
        for (c in database.listContacts()) {
            val peerProfile = master?.let { key ->
                runCatching {
                    database.getUnsealedSignalState(key, "peer_profile_v1:${c.routeId}")
                        ?.let { JSONObject(String(it, Charsets.UTF_8)) }
                }.getOrNull()
            }
            arr.pushMap(
                Arguments.createMap().apply {
                    putString("routeId", c.routeId)
                    putString("localAlias", c.localAlias)
                    val pName = peerProfile?.optString("displayName", "").orEmpty()
                    val pPhoto = peerProfile?.optString("photoDataUri", "").orEmpty()
                    if (pName.isNotEmpty()) putString("peerDisplayName", pName)
                    if (pPhoto.isNotEmpty() && isValidProfilePhotoDataUri(pPhoto)) putString("peerPhotoDataUri", pPhoto)
                    putBoolean("verified", c.verified)
                    putBoolean("identityChanged", c.identityChanged)
                    putBoolean("blocked", c.blocked)
                    putInt("unreadCount", c.unreadCount)
                    putString("unreadKind", c.unreadKind)
                    putString("strictestMode", c.strictestMode)
                },
            )
        }
        promise.resolve(arr)
    }

    override fun getConstants(): MutableMap<String, Any> = mutableMapOf(
        "pairLab" to (app.seyru.mobile.BuildConfig.DEBUG && reactContext.packageName == "app.seyru.mobile.dev.pairlab"),
        "devPairingEnabled" to true,
    )

    private fun pairingQR(text: String): String {
        require(text.length in 16..220)
        val matrix = com.google.zxing.qrcode.QRCodeWriter().encode(text, com.google.zxing.BarcodeFormat.QR_CODE, 600, 600)
        val bitmap = android.graphics.Bitmap.createBitmap(600, 600, android.graphics.Bitmap.Config.ARGB_8888)
        val pixels = IntArray(600 * 600) { if (matrix[it % 600, it / 600]) -16777216 else -1 }
        bitmap.setPixels(pixels,0,600,0,0,600,600)
        val stream = java.io.ByteArrayOutputStream()
        bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, stream)
        bitmap.recycle()
        return Base64.getEncoder().encodeToString(stream.toByteArray())
    }

    private fun launchQrGalleryPicker(promise: Promise) {
        val activity = currentActivity
        if (activity == null || activity.isFinishing || activity.isDestroyed) {
            promise.resolve("")
            return
        }
        qrPickerPromise?.resolve("")
        qrPickerPromise = promise
        val intent = android.content.Intent(android.content.Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(android.content.Intent.CATEGORY_OPENABLE)
            .setType("image/*")
        try {
            activity.startActivityForResult(intent, 6733)
        } catch (_: Exception) {
            qrPickerPromise = null
            promise.reject("PICKER_UNAVAILABLE", "Could not open your photo gallery.")
        }
    }

    private fun loadOrCreatePermanentId(master: ByteArray): JSONObject {
        val raw = database.getUnsealedSignalState(master, "my_permanent_id_v1")
        if (raw != null) {
            return JSONObject(String(raw, Charsets.UTF_8))
        }
        val code = SeyruCrossPair.newPermanentCode()
        val core = SeyruCrossPair.normalizeCodeCore(code)
        val kp = SeyruCrossPair.generateKeyPair()
        val ownerSecret = SeyruCrossPair.randomOwnerSecret()
        val obj = JSONObject()
            .put("code", code)
            .put("core", core)
            .put("pubB64", kp.pubB64)
            .put("privB64", kp.privPkcs8B64)
            .put("ownerSecret", ownerSecret)
        database.putSealedSignalState(master, "my_permanent_id_v1", obj.toString().toByteArray(Charsets.UTF_8))
        return obj
    }

    private fun savePermanentId(master: ByteArray, obj: JSONObject) {
        database.putSealedSignalState(master, "my_permanent_id_v1", obj.toString().toByteArray(Charsets.UTF_8))
    }

    private fun loadCrossPairKey(master: ByteArray, routeId: String): ByteArray? {
        val raw = database.getUnsealedSignalState(master, "xpair_key_v1:$routeId") ?: return null
        return Base64.getDecoder().decode(String(raw, Charsets.UTF_8))
    }

    private fun saveCrossPairKey(master: ByteArray, routeId: String, key32: ByteArray) {
        database.putSealedSignalState(
            master,
            "xpair_key_v1:$routeId",
            Base64.getEncoder().encodeToString(key32).toByteArray(Charsets.UTF_8),
        )
    }

    private fun lookupCrossPairRouteByPub(master: ByteArray, pubB64: String): String? {
        val raw = database.getUnsealedSignalState(master, "xpair_pub_v1:$pubB64") ?: return null
        return String(raw, Charsets.UTF_8)
    }

    private fun mapCrossPairPubToRoute(master: ByteArray, pubB64: String, routeId: String) {
        database.putSealedSignalState(master, "xpair_pub_v1:$pubB64", routeId.toByteArray(Charsets.UTF_8))
    }

    @ReactMethod
    fun pairDevice(op: String, payload: String, generation: Double, promise: Promise) {
        val master = requireUnlockedMasterKey(generation, promise) ?: return
        try {
            require(payload.length <= 30000)
            val p = JSONObject(payload)
            val encoder = Base64.getUrlEncoder().withoutPadding()
            fun fresh() = encoder.encodeToString(ByteArray(32).also { SecureRandom().nextBytes(it) })
            fun hash(s: String) = MessageDigest.getInstance("SHA-256").digest(s.toByteArray()).joinToString("") { "%02x".format(it) }
            when (op) {
                "xp_get" -> {
                    val me = loadOrCreatePermanentId(master)
                    val core = me.getString("core")
                    val out = JSONObject()
                        .put("code", me.getString("code"))
                        .put("codeDigestHex", SeyruCrossPair.handleCodeDigestHex(core))
                        .put("ownerSecret", me.getString("ownerSecret"))
                        .put("ownerDigestHex", SeyruCrossPair.sha256Hex(me.getString("ownerSecret")))
                        .put("pubB64", me.getString("pubB64"))
                        .put("inboxRouteId", me.optString("inboxRouteId", ""))
                        .put("inboxReadCap", me.optString("inboxReadCap", ""))
                        .put("inboxWriteCap", me.optString("inboxWriteCap", ""))
                        .put("registered", me.optBoolean("registered", false))
                    promise.resolve(out.toString())
                    return
                }
                "xp_save_inbox" -> {
                    val me = loadOrCreatePermanentId(master)
                    val routeId = p.getString("routeId")
                    val readCap = p.getString("readCap")
                    val writeCap = p.getString("writeCap")
                    me.put("inboxRouteId", routeId)
                        .put("inboxReadCap", readCap)
                        .put("inboxWriteCap", writeCap)
                        .put("registered", p.optBoolean("registered", true))
                    savePermanentId(master, me)
                    val core = me.getString("core")
                    val card = JSONObject()
                        .put("v", 1)
                        .put("routeId", routeId)
                        .put("writeCap", writeCap)
                        .put("pubB64", me.getString("pubB64"))
                        .put("proto", "xpair-v1")
                        .toString()
                    val cardEnc = SeyruCrossPair.sealBase64(SeyruCrossPair.handleKey32(core), card)
                    val out = JSONObject()
                        .put("code", me.getString("code"))
                        .put("codeDigestHex", SeyruCrossPair.handleCodeDigestHex(core))
                        .put("ownerDigestHex", SeyruCrossPair.sha256Hex(me.getString("ownerSecret")))
                        .put("cardEnc", cardEnc)
                    promise.resolve(out.toString())
                    return
                }
                "xp_open_card" -> {
                    val core = SeyruCrossPair.normalizeCodeCore(p.getString("code"))
                    val cardJson = SeyruCrossPair.openBase64(SeyruCrossPair.handleKey32(core), p.getString("cardEnc"))
                    promise.resolve(cardJson)
                    return
                }
                "xp_code_digest" -> {
                    val core = SeyruCrossPair.normalizeCodeCore(p.getString("code"))
                    promise.resolve(
                        JSONObject()
                            .put("code", SeyruCrossPair.formatCode(core))
                            .put("codeDigestHex", SeyruCrossPair.handleCodeDigestHex(core))
                            .toString(),
                    )
                    return
                }
                "xp_add_contact" -> {
                    val me = loadOrCreatePermanentId(master)
                    val peerRouteId = p.getString("peerRouteId")
                    val peerWriteCap = p.getString("peerWriteCap")
                    val peerPubB64 = p.getString("peerPubB64")
                    val localRouteId = p.getString("localRouteId")
                    val localReadCap = p.getString("localReadCap")
                    val localWriteCap = p.getString("localWriteCap")
                    val alias = p.optString("alias", "New contact").trim().ifEmpty { "New contact" }.take(48)
                    val mode = p.optString("mode", "standard")
                    val myPub = me.getString("pubB64")
                    val myPriv = me.getString("privB64")
                    require(peerRouteId != localRouteId && peerPubB64 != myPub)
                    val sharedKey = SeyruCrossPair.deriveSharedKey32(myPriv, myPub, peerPubB64)
                    saveCrossPairKey(master, localRouteId, sharedKey)
                    mapCrossPairPubToRoute(master, peerPubB64, localRouteId)
                    signalEngine.saveRouteCaps(
                        master,
                        RouteCapConfig(
                            routeId = localRouteId,
                            readCapability = localReadCap,
                            writeCapability = localWriteCap,
                            peerWriteRouteId = peerRouteId,
                            peerWriteCapability = peerWriteCap,
                            mode = mode,
                            afterSeq = 0L,
                        ),
                    )
                    val fp = SeyruCrossPair.sha256Hex(peerPubB64)
                    database.upsertContact(localRouteId, alias, fp, mode, System.currentTimeMillis())
                    val knockInner = JSONObject()
                        .put("type", "xpair")
                        .put("routeId", localRouteId)
                        .put("writeCap", localWriteCap)
                        .put("pubB64", myPub)
                        .put("name", alias)
                        .toString()
                    val knockWire = JSONObject()
                        .put("xp", 1)
                        .put("fromPub", myPub)
                        .put("ct", SeyruCrossPair.sealBase64(sharedKey, knockInner))
                        .toString()
                    val knockB64 = Base64.getEncoder().encodeToString(knockWire.toByteArray(Charsets.UTF_8))
                    promise.resolve(
                        JSONObject()
                            .put("routeId", localRouteId)
                            .put("peerRouteId", peerRouteId)
                            .put("peerWriteCap", peerWriteCap)
                            .put("knockEnvelopeBase64", knockB64)
                            .toString(),
                    )
                    return
                }
                "xp_delete_info" -> {
                    val raw = database.getUnsealedSignalState(master, "my_permanent_id_v1")
                    if (raw == null) {
                        promise.resolve("")
                    } else {
                        val me = JSONObject(String(raw, Charsets.UTF_8))
                        val out = JSONObject()
                            .put("routeId", me.optString("inboxRouteId", ""))
                            .put("codeDigestHex", SeyruCrossPair.handleCodeDigestHex(me.getString("core")))
                            .put("ownerSecret", me.getString("ownerSecret"))
                        promise.resolve(out.toString())
                    }
                    return
                }
                "labOwner" -> {
                    promise.resolve(fresh())
                    return
                }
                "qr" -> { promise.resolve(pairingQR(p.getString("text"))); return }
                "newId" -> {
                    val alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
                    val rng = SecureRandom()
                    val chars = CharArray(10) { alphabet[rng.nextInt(alphabet.length)] }
                    promise.resolve("SRY-${String(chars, 0, 5)}-${String(chars, 5, 5)}")
                    return
                }
                "deriveId" -> {
                    val sanitized = p.getString("code").uppercase()
                        .replace('O', '0')
                        .replace('I', '1')
                        .replace('L', '1')
                        .replace(Regex("[^0-9A-Z]"), "")
                    val core = if (sanitized.startsWith("SRY") && sanitized.length == 13) sanitized.substring(3) else sanitized
                    require(core.length == 10 && core.all { it in "0123456789ABCDEFGHJKMNPQRSTVWXYZ" })
                    val formatted = "SRY-${core.substring(0, 5)}-${core.substring(5, 10)}"
                    fun shaBytes(s: String) = MessageDigest.getInstance("SHA-256").digest(s.toByteArray(Charsets.UTF_8))
                    val derivedKey = encoder.encodeToString(shaBytes("seyru-bundle-key-v1|$core"))
                    val derivedSecret = encoder.encodeToString(shaBytes("seyru-secret-v1|$core"))
                    val secretDigest = hash(derivedSecret)
                    val codeDigest = hash("seyru-code-v1|$core")
                    promise.resolve(
                        JSONObject()
                            .put("code", formatted)
                            .put("key", derivedKey)
                            .put("secret", derivedSecret)
                            .put("digest", secretDigest)
                            .put("codeDigest", codeDigest)
                            .toString(),
                    )
                    return
                }
                "pickQr" -> {
                    handler.post {
                        if (!fsm.isVisible(generation.toLong())) { promise.reject("STALE_SESSION", "Unlock again"); return@post }
                        launchQrGalleryPicker(promise)
                    }
                    return
                }
                "claimQr" -> {
                    val saved = pendingQrTicket
                    pendingQrTicket = null
                    if (saved != null && saved.second > System.currentTimeMillis()) {
                        promise.resolve(saved.first)
                    } else {
                        promise.resolve("")
                    }
                    return
                }
                "scan" -> {
                    val activity = currentActivity
                    val owner = activity as? LifecycleOwner ?: error("no activity")
                    handler.post {
                        if (!fsm.isVisible(generation.toLong())) { promise.reject("STALE_SESSION","Unlock again"); return@post }
                        cameraGuard.scan(
                            owner = owner,
                            generation = generation.toLong(),
                            rear = true,
                            hostActivity = activity,
                            onPickGallery = {
                                cameraGuard.endScan("", invokeCallback = false)
                                launchQrGalleryPicker(promise)
                            },
                        ) { promise.resolve(it) }
                    }
                    return
                }
                "stop" -> { handler.post { if (camera.isInitialized()) cameraGuard.endScan() }; promise.resolve(""); return }
            }
            require(SeyruCryptoProvider.isAuditedSignalLinked())
            val route = p.getString("route")
            val role = p.getString("role")
            val mode = p.getString("mode")
            require(mode == fsm.snapshot().mode.name.lowercase(java.util.Locale.ROOT))
            require(role in listOf("creator","redeemer") && route.matches(Regex("[0-9a-f]{32}")))
            val keyText = p.getString("key").ifEmpty { fresh() }
            val key = Base64.getUrlDecoder().decode(keyText)
            require(key.size == 32)
            if (op == "pack") {
                val b = signalEngine.exportPreKeyBundleJson(master, route, p.getString("write"))
                val bytes = JSONObject(b).put("role",role).put("mode",mode).toString().toByteArray()
                val (cipher, iv) = database.sealBytes(key, bytes)
                val secret = fresh()
                val result = JSONObject().put("key",keyText).put("secret",secret).put("digest",hash(secret))
                    .put("sealed",Base64.getEncoder().encodeToString(iv + cipher))
                key.fill(0)
                promise.resolve(result.toString())
                return
            }
            require(op == "inspect" || op == "finish")
            val peer = p.getString("peer")
            val sealed = p.getString("sealed")
            val mine = p.getString("mine")
            fun unpack(s: String): JSONObject {
                val raw = Base64.getDecoder().decode(s)
                require(raw.size in 29..9000)
                return JSONObject(String(database.unsealBytes(key, raw.copyOfRange(12,raw.size), raw.copyOfRange(0,12)), Charsets.UTF_8))
            }
            val remote = unpack(sealed)
            val local = unpack(mine)
            key.fill(0)
            require(remote.getString("role") == (if (role == "creator") "redeemer" else "creator"))
            require(local.getString("role") == role && local.getString("routeId") == route)
            require(local.getString("mode") == mode && remote.getString("mode") == mode)
            require(peer != route && remote.getString("routeId") == peer && remote.getInt("deviceId") == 1)
            val identity = remote.getString("identityKeyB64")
            require(identity != local.getString("identityKeyB64") && Base64.getDecoder().decode(identity).size == 33)
            val write = remote.getString("writeCapability")
            require(write.matches(Regex("[A-Za-z0-9_-]{43}")))
            val ordered = if (role == "creator") "$mine|$sealed" else "$sealed|$mine"
            val code = hash("seyru-pair-v2|" + p.getString("invite") + "|" + ordered).take(24).uppercase().chunked(4).joinToString(" ")
            require(System.currentTimeMillis() < p.getLong("until"))
            if (op == "inspect") { promise.resolve(code); return }
            val alias = p.getString("alias").trim()
            require(alias.length in 1..48 && local.getString("writeCapability") == p.getString("write"))
            require(database.listContacts().none { it.routeId == route || it.peerIdentityFp == hash(identity) })
            val result = signalEngine.establishPeerSession(master,route,peer,write,remote.toString(),mode,p.getString("read"),p.getString("write"))
            require(result.second && fsm.isVisible(generation.toLong()))
            database.upsertContact(route, alias, hash(identity), mode, System.currentTimeMillis())
            require(database.listContacts().any { it.routeId == route && it.verified })
            promise.resolve(code)
        } catch (_: Exception) {
            promise.reject("PAIR_FAILED","Could not verify this invitation. Check for an existing contact or request a fresh code.")
        }
    }

    @ReactMethod
    fun renameContact(routeId: String, localAlias: String, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        database.renameContact(routeId, localAlias.trim())
        promise.resolve(null)
    }

    @ReactMethod
    fun blockContact(routeId: String, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        transientMasterKey?.let { sweep(it, routeId, "", true) }
        database.setBlocked(routeId, true)
        promise.resolve(null)
    }

    @ReactMethod
    fun unblockContact(routeId: String, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        database.setBlocked(routeId, false)
        promise.resolve(null)
    }

    @ReactMethod
    fun removeContact(routeId: String, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        transientMasterKey?.let { sweep(it, routeId, "", true) }
        database.deleteSignalStatesByPrefix("peer_profile_v1:$routeId")
        database.removeContact(routeId)
        promise.resolve(null)
    }

    @ReactMethod
    fun clearConversation(routeId: String, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        transientMasterKey?.let { sweep(it, routeId, "", true) }
        database.clearAllForRoute(routeId)
        promise.resolve(null)
    }

    private fun isMaximumRoute(routeId: String): Boolean {
        if (fsm.snapshot().mode == ProtectionMode.MAXIMUM) return true
        return database.listContacts().any { it.routeId == routeId && it.strictestMode == "maximum" }
    }

    private fun normalizeRetention(raw: String?): String =
        when (raw?.trim()?.lowercase(java.util.Locale.ROOT)) {
            "6h" -> "6h"
            "24h" -> "24h"
            else -> "after_view"
        }

    private fun saveRetentionMode(master: ByteArray, routeId: String, mode: String) {
        database.putSealedSignalState(master, "retention_v1:$routeId", normalizeRetention(mode).toByteArray(Charsets.UTF_8))
    }

    private fun loadRetentionMode(master: ByteArray, routeId: String): String {
        val raw = database.getUnsealedSignalState(master, "retention_v1:$routeId") ?: return "after_view"
        return normalizeRetention(String(raw, Charsets.UTF_8))
    }

    private fun retentionTtlMs(mode: String): Long =
        when (mode) {
            "6h" -> 6L * 3600_000L
            "24h" -> 24L * 3600_000L
            else -> 0L
        }

    @ReactMethod
    fun openConversation(routeId: String, generation: Double, promise: Promise) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        activeLiveRoutes.add(routeId)
        val arr = Arguments.createArray()
        if (isMaximumRoute(routeId)) {
            val list = volatileMaxMessages[routeId].orEmpty()
            for ((row, label) in list) {
                arr.pushMap(messageRowToMap(row, label))
            }
            promise.resolve(arr)
            return
        }
        val now = System.currentTimeMillis()
        database.sweepExpired(now)
        val retention = loadRetentionMode(key, routeId)
        val ttl = retentionTtlMs(retention)
        val rows = database.listMessagesForRoute(routeId, now)
        for (row in rows) {
            if (ttl > 0L && now >= row.createdAtMs + ttl) continue
            val label = if (row.kind == "text") {
                String(database.unsealBytes(key, row.sealedPayload, row.payloadIv), Charsets.UTF_8)
            } else {
                null
            }
            arr.pushMap(messageRowToMap(row, label))
        }
        promise.resolve(arr)
    }

    @ReactMethod
    fun closeConversation(routeId: String, promise: Promise) {
        ram.filterValues { it.info.getString("route") == routeId }.keys.forEach { discard(it) }
        activeLiveRoutes.remove(routeId)
        volatileMaxMessages.remove(routeId)
        val retention = transientMasterKey?.let { loadRetentionMode(it, routeId) } ?: "after_view"
        if (retention == "after_view") {
            database.clearAllForRoute(routeId)
        }
        promise.resolve(null)
    }

    @ReactMethod
    fun sendEncryptedText(routeId: String, draftText: String, generation: Double, promise: Promise) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        if (!SeyruCryptoProvider.isAuditedSignalLinked()) {
            promise.reject("PROTOCOL_GATE_BLOCKED", "Audited Signal protocol library unavailable")
            return
        }
        val now = System.currentTimeMillis()
        val exp = now + if (isMaximumRoute(routeId)) 60_000L else 24 * 60 * 60_000L
        val handle = UUID.randomUUID().toString()
        if (isMaximumRoute(routeId)) {
            val row = MessageRow(
                messageHandle = handle,
                routeId = routeId,
                direction = "out",
                kind = "text",
                status = "queued",
                sealedPayload = ByteArray(0),
                payloadIv = ByteArray(0),
                viewOnceSeconds = 0,
                consumed = false,
                createdAtMs = now,
                expiresAtMs = exp,
            )
            volatileMaxMessages.getOrPut(routeId) { mutableListOf() }.add(row to draftText)
            promise.resolve(messageRowToMap(row, draftText))
            return
        }
        val (sealed, iv) = database.sealBytes(key, draftText.toByteArray(Charsets.UTF_8))
        val row = MessageRow(
            messageHandle = handle,
            routeId = routeId,
            direction = "out",
            kind = "text",
            status = "queued",
            sealedPayload = sealed,
            payloadIv = iv,
            viewOnceSeconds = 0,
            consumed = false,
            createdAtMs = now,
            expiresAtMs = exp,
        )
        database.insertMessage(row)
        promise.resolve(messageRowToMap(row, draftText))
    }

    @ReactMethod
    fun buildLocalPreKeyBundle(routeId: String, writeCapability: String, generation: Double, promise: Promise) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        if (!SeyruCryptoProvider.isAuditedSignalLinked()) {
            promise.reject("PROTOCOL_GATE_BLOCKED", "Audited Signal protocol library unavailable")
            return
        }
        try {
            promise.resolve(signalEngine.exportPreKeyBundleJson(key, routeId, writeCapability))
        } catch (e: Exception) {
            promise.reject("SIGNAL_BUNDLE_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun establishPeerSignalSession(
        routeId: String,
        readCapability: String,
        writeCapability: String,
        peerWriteRouteId: String,
        peerWriteCapability: String,
        bundleJson: String,
        mode: String,
        generation: Double,
        promise: Promise,
    ) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        if (!SeyruCryptoProvider.isAuditedSignalLinked()) {
            promise.reject("PROTOCOL_GATE_BLOCKED", "Audited Signal protocol library unavailable")
            return
        }
        try {
            val (safetyCode, verified) = signalEngine.establishPeerSession(
                masterKey32 = key,
                localRouteId = routeId,
                peerWriteRouteId = peerWriteRouteId,
                peerWriteCapability = peerWriteCapability,
                bundleJson = bundleJson,
                mode = mode,
                readCapability = readCapability,
                localWriteCapability = writeCapability,
            )
            promise.resolve(
                Arguments.createMap().apply {
                    putString("safetyCode", safetyCode)
                    putBoolean("verified", verified)
                },
            )
        } catch (e: Exception) {
            promise.reject("SIGNAL_SESSION_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun prepareOutgoingSignalEnvelope(
        routeId: String,
        kind: String,
        bodyText: String,
        deliveryId: String,
        generation: Double,
        promise: Promise,
    ) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        if (!SeyruCryptoProvider.isAuditedSignalLinked()) {
            promise.reject("PROTOCOL_GATE_BLOCKED", "Audited Signal protocol library unavailable")
            return
        }
        val liveOnly = isMaximumRoute(routeId)
        if (liveOnly && kind != "text" && kind != "receipt" && kind != "attachment" && kind != "profile" && kind != "call" && kind != "retention") {
            promise.reject("UNSUPPORTED_LIVE_MEDIA", "Maximum mode allows ephemeral text only")
            return
        }
        try {
            if (kind == "retention") saveRetentionMode(key, routeId, bodyText)
            val body = if (kind == "attachment") mediaBody(routeId, bodyText, key, false, liveOnly) else bodyText
            val xpKey = loadCrossPairKey(key, routeId)
            val wire = if (xpKey != null) {
                val me = loadOrCreatePermanentId(key)
                val caps = requireNotNull(signalEngine.loadRouteCaps(key, routeId))
                val innerObj = JSONObject()
                    .put("type", kind)
                    .put("deliveryId", deliveryId)
                    .put("body", body)
                    .put("text", if (kind == "text") body else "")
                if (kind == "retention") innerObj.put("mode", normalizeRetention(body))
                val inner = innerObj.toString()
                val ct = SeyruCrossPair.sealBase64(xpKey, inner)
                val outer = JSONObject()
                    .put("xp", 1)
                    .put("fromPub", me.getString("pubB64"))
                    .put("ct", ct)
                    .toString()
                EncryptedWireEnvelope(
                    routeId = routeId,
                    peerRouteId = caps.peerWriteRouteId,
                    writeCapability = caps.peerWriteCapability,
                    envelopeBase64 = Base64.getEncoder().encodeToString(outer.toByteArray(Charsets.UTF_8)),
                    ciphertextType = 99,
                )
            } else {
                signalEngine.encryptOutgoing(key, routeId, kind, body, deliveryId)
            }
            val handle = UUID.randomUUID().toString()
            val now = System.currentTimeMillis()
            if (kind == "text") {
                val exp = now + if (liveOnly) 60_000L else 24 * 60 * 60_000L
                if (liveOnly) {
                    val row = MessageRow(
                        messageHandle = handle,
                        routeId = routeId,
                        direction = "out",
                        kind = "text",
                        status = "queued",
                        sealedPayload = ByteArray(0),
                        payloadIv = ByteArray(0),
                        viewOnceSeconds = 0,
                        consumed = false,
                        createdAtMs = now,
                        expiresAtMs = exp,
                    )
                    volatileMaxMessages.getOrPut(routeId) { mutableListOf() }.add(row to bodyText)
                    deliveryToHandleMap[deliveryId] = handle to true
                } else {
                    val (sealed, iv) = database.sealBytes(key, bodyText.toByteArray(Charsets.UTF_8))
                    val row = MessageRow(
                        messageHandle = handle,
                        routeId = routeId,
                        direction = "out",
                        kind = "text",
                        status = "queued",
                        sealedPayload = sealed,
                        payloadIv = iv,
                        viewOnceSeconds = 0,
                        consumed = false,
                        createdAtMs = now,
                        expiresAtMs = exp,
                    )
                    database.insertMessage(row)
                    deliveryToHandleMap[deliveryId] = handle to false
                }
            }
            promise.resolve(
                Arguments.createMap().apply {
                    putString("routeId", wire.routeId)
                    putString("peerRouteId", wire.peerRouteId)
                    putString("writeCapability", wire.writeCapability)
                    putString("envelopeBase64", wire.envelopeBase64)
                    putInt("ciphertextType", wire.ciphertextType)
                    putBoolean("liveOnly", liveOnly)
                    putString("messageHandle", handle)
                },
            )
        } catch (e: Exception) {
            promise.reject("SIGNAL_ENCRYPT_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun markMessageSent(messageHandle: String, seq: Double, generation: Double, promise: Promise) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        for ((_, list) in volatileMaxMessages) {
            for (i in list.indices) {
                if (list[i].first.messageHandle == messageHandle) {
                    val updated = if (list[i].first.status == "delivered") list[i].first else list[i].first.copy(status = "awaiting_ack")
                    list[i] = updated to list[i].second
                    promise.resolve(messageRowToMap(updated, list[i].second))
                    return
                }
            }
        }
        val row = database.getMessage(messageHandle)
        if (row == null) {
            promise.reject("UNKNOWN", "Message handle not found")
            return
        }
        if (row.status != "delivered") database.updateMessageStatus(messageHandle, "awaiting_ack")
        val updated = if (row.status == "delivered") row else row.copy(status = "awaiting_ack")
        val label = if (updated.kind == "text") {
            String(database.unsealBytes(key, updated.sealedPayload, updated.payloadIv), Charsets.UTF_8)
        } else {
            null
        }
        promise.resolve(messageRowToMap(updated, label))
    }

    @ReactMethod
    fun receiveIncomingSignalEnvelope(
        routeId: String,
        seq: Double,
        deliveryId: String,
        payloadBase64: String,
        liveOnly: Boolean,
        generation: Double,
        promise: Promise,
    ) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        if (!SeyruCryptoProvider.isAuditedSignalLinked()) {
            promise.reject("PROTOCOL_GATE_BLOCKED", "Audited Signal protocol library unavailable")
            return
        }
        val isMax = liveOnly || isMaximumRoute(routeId)
        val now = System.currentTimeMillis()
        val replayKey = "$routeId:$deliveryId"
        val isDuplicate = if (isMax) volatileReplayIds.contains(replayKey) else database.hasReplayMarker(replayKey, now)
        if (isDuplicate) {
            promise.resolve(Arguments.createMap().apply { putBoolean("handled", false) })
            return
        }
        try {
            val rawWireText = runCatching {
                String(Base64.getDecoder().decode(payloadBase64), Charsets.UTF_8)
            }.getOrNull()
            val xpOuter = rawWireText?.let { runCatching { JSONObject(it) }.getOrNull() }?.takeIf { it.optInt("xp", 0) == 1 }
            val decKind: String
            val decBody: String
            var effectiveRouteId = routeId
            if (xpOuter != null) {
                val fromPub = xpOuter.getString("fromPub")
                val ct = xpOuter.getString("ct")
                val me = loadOrCreatePermanentId(key)
                val existingMappedRoute = lookupCrossPairRouteByPub(key, fromPub)
                val xpKey = (existingMappedRoute?.let { loadCrossPairKey(key, it) })
                    ?: loadCrossPairKey(key, routeId)
                    ?: SeyruCrossPair.deriveSharedKey32(me.getString("privB64"), me.getString("pubB64"), fromPub)
                val inner = JSONObject(SeyruCrossPair.openBase64(xpKey, ct))
                val innerType = inner.optString("type", "")
                if (innerType == "xpair") {
                    val peerRouteId = inner.getString("routeId")
                    val peerWriteCap = inner.getString("writeCap")
                    val peerName = inner.optString("name", "New contact").trim().ifEmpty { "New contact" }.take(48)
                    val sharedKey = SeyruCrossPair.deriveSharedKey32(me.getString("privB64"), me.getString("pubB64"), fromPub)
                    saveCrossPairKey(key, peerRouteId, sharedKey)
                    mapCrossPairPubToRoute(key, fromPub, peerRouteId)
                    val inboxRead = me.optString("inboxReadCap", "")
                    val inboxWrite = me.optString("inboxWriteCap", "")
                    signalEngine.saveRouteCaps(
                        key,
                        RouteCapConfig(
                            routeId = peerRouteId,
                            readCapability = inboxRead,
                            writeCapability = inboxWrite,
                            peerWriteRouteId = peerRouteId,
                            peerWriteCapability = peerWriteCap,
                            mode = fsm.snapshot().mode.name.lowercase(java.util.Locale.ROOT),
                            afterSeq = 0L,
                        ),
                    )
                    database.upsertContact(
                        peerRouteId,
                        peerName,
                        SeyruCrossPair.sha256Hex(fromPub),
                        fsm.snapshot().mode.name.lowercase(java.util.Locale.ROOT),
                        System.currentTimeMillis(),
                    )
                    if (isMax) volatileReplayIds.add(replayKey)
                    else database.recordReplayMarker(replayKey, now + 48 * 60 * 60_000L)
                    promise.resolve(
                        Arguments.createMap().apply {
                            putBoolean("handled", true)
                            putString("profileUpdatedRouteId", peerRouteId)
                        },
                    )
                    return
                }
                if (existingMappedRoute != null) {
                    effectiveRouteId = existingMappedRoute
                }
                decKind = innerType
                decBody = when {
                    inner.has("body") && inner.optString("body", "").isNotEmpty() -> inner.optString("body", "")
                    innerType == "text" -> inner.optString("text", "")
                    innerType == "profile" -> inner.toString()
                    innerType == "call" -> inner.toString()
                    innerType == "retention" -> inner.optString("mode", inner.optString("body", "after_view"))
                    innerType == "receipt" -> inner.optString("targetDeliveryId", inner.optString("body", ""))
                    else -> inner.toString()
                }
                require(decKind in setOf("text", "receipt", "attachment", "profile", "call", "retention"))
            } else {
                val dec = signalEngine.decryptIncoming(key, routeId, payloadBase64)
                require(dec.targetDeliveryId == deliveryId && dec.kind in setOf("text","receipt","attachment","profile","call","retention"))
                decKind = dec.kind
                decBody = dec.bodyText
            }
            if (isMax) volatileReplayIds.add(replayKey)
            else database.recordReplayMarker(replayKey, now + 48 * 60 * 60_000L)
            val res = Arguments.createMap().apply {
                putBoolean("handled", true)
                putString("routeId", effectiveRouteId)
            }
            if (decKind == "retention") {
                val modeVal = normalizeRetention(decBody)
                saveRetentionMode(key, effectiveRouteId, modeVal)
                res.putString("retentionMode", modeVal)
                promise.resolve(res)
                return
            }
            if (decKind == "call") {
                res.putString("callSignal", decBody)
                promise.resolve(res)
                return
            }
            if (decKind == "profile") {
                val obj = JSONObject(decBody)
                val pName = obj.optString("displayName", "").trim().take(48)
                val pPhoto = obj.optString("photoDataUri", "")
                require(isValidProfilePhotoDataUri(pPhoto))
                val saved = JSONObject()
                    .put("displayName", pName)
                    .put("photoDataUri", pPhoto)
                    .toString()
                database.putSealedSignalState(key, "peer_profile_v1:$effectiveRouteId", saved.toByteArray(Charsets.UTF_8))
                res.putString("profileUpdatedRouteId", effectiveRouteId)
                promise.resolve(res)
                return
            }
            if (decKind == "attachment") {
                res.putString("attachment", mediaBody(effectiveRouteId, decBody, key, true, liveOnly))
                promise.resolve(res)
                return
            }
            if (decKind == "receipt") {
                val targetId = decBody
                val entry = deliveryToHandleMap[targetId]
                if (entry != null) {
                    val (handle, isVol) = entry
                    if (isVol) {
                        volatileMaxMessages[effectiveRouteId]?.let { list ->
                            for (i in list.indices) {
                                if (list[i].first.messageHandle == handle) {
                                    list[i] = list[i].first.copy(status = "delivered") to list[i].second
                                    res.putMap("message", messageRowToMap(list[i].first, list[i].second))
                                    deliveryToHandleMap.remove(targetId)
                                }
                            }
                        }
                    } else {
                        val row = database.getMessage(handle)
                        if (row != null && row.routeId == effectiveRouteId && row.direction == "out") {
                            database.updateMessageStatus(handle, "delivered")
                            val label = String(database.unsealBytes(key,row.sealedPayload,row.payloadIv),Charsets.UTF_8)
                            res.putMap("message",messageRowToMap(row.copy(status = "delivered"),label))
                            deliveryToHandleMap.remove(targetId)
                        }
                    }
                }
                promise.resolve(res)
                return
            }

            val handle = UUID.randomUUID().toString()
            val exp = now + if (isMax) 60_000L else 24 * 60 * 60_000L
            val row: MessageRow
            if (isMax) {
                row = MessageRow(
                    messageHandle = handle,
                    routeId = effectiveRouteId,
                    direction = "in",
                    kind = "text",
                    status = "delivered",
                    sealedPayload = ByteArray(0),
                    payloadIv = ByteArray(0),
                    viewOnceSeconds = 0,
                    consumed = false,
                    createdAtMs = now,
                    expiresAtMs = exp,
                )
                volatileMaxMessages.getOrPut(effectiveRouteId) { mutableListOf() }.add(row to decBody)
            } else {
                val (sealed, iv) = database.sealBytes(key, decBody.toByteArray(Charsets.UTF_8))
                row = MessageRow(
                    messageHandle = handle,
                    routeId = effectiveRouteId,
                    direction = "in",
                    kind = "text",
                    status = "delivered",
                    sealedPayload = sealed,
                    payloadIv = iv,
                    viewOnceSeconds = 0,
                    consumed = false,
                    createdAtMs = now,
                    expiresAtMs = exp,
                )
                database.insertMessage(row)
            }
            val caps = signalEngine.loadRouteCaps(key, effectiveRouteId)
            res.putMap("message", messageRowToMap(row, decBody))
            res.putString("receiptForDeliveryId", deliveryId)
            if (caps != null) {
                if (caps.peerWriteRouteId.isNotBlank()) res.putString("peerWriteRouteId", caps.peerWriteRouteId)
                if (caps.peerWriteCapability.isNotBlank()) res.putString("peerWriteCapability", caps.peerWriteCapability)
            }
            promise.resolve(res)
        } catch (e: Exception) {
            promise.reject("SIGNAL_DECRYPT_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun getMuxSubscriptions(generation: Double, promise: Promise) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        val capsList = signalEngine.listAllRouteCaps(key)
        val arr = Arguments.createArray()
        val seen = mutableSetOf<String>()
        val allowed = database.listContacts().filter { it.verified && !it.identityChanged && !it.blocked }.map { it.routeId }.toSet()
        for (c in capsList) {
            if (c.routeId !in allowed) continue
            if (c.readCapability.isBlank()) continue
            val isMax = c.mode == "maximum" || fsm.snapshot().mode == ProtectionMode.MAXIMUM
            val liveActive = !isMax || activeLiveRoutes.contains(c.routeId)
            if (isMax && !liveActive) continue
            // For cross-paired contacts received via permanent inbox, c.readCapability belongs to inbox route.
            val meRaw = database.getUnsealedSignalState(key, "my_permanent_id_v1")
            val inboxRoute = meRaw?.let { runCatching { JSONObject(String(it, Charsets.UTF_8)).optString("inboxRouteId", "") }.getOrNull() }.orEmpty()
            val inboxRead = meRaw?.let { runCatching { JSONObject(String(it, Charsets.UTF_8)).optString("inboxReadCap", "") }.getOrNull() }.orEmpty()
            val subRouteId = if (inboxRoute.isNotEmpty() && c.readCapability == inboxRead) inboxRoute else c.routeId
            if (!seen.add(subRouteId)) continue
            arr.pushMap(
                Arguments.createMap().apply {
                    putString("routeId", subRouteId)
                    putString("readCapability", c.readCapability)
                    putDouble("afterSeq", c.afterSeq.toDouble())
                    putBoolean("liveActive", liveActive)
                },
            )
        }
        // Always subscribe to our permanent inbox route so cross-platform knocks arrive live.
        runCatching {
            val meRaw = database.getUnsealedSignalState(key, "my_permanent_id_v1") ?: return@runCatching
            val me = JSONObject(String(meRaw, Charsets.UTF_8))
            val inboxRoute = me.optString("inboxRouteId", "")
            val inboxRead = me.optString("inboxReadCap", "")
            if (inboxRoute.isNotEmpty() && inboxRead.isNotEmpty() && seen.add(inboxRoute)) {
                arr.pushMap(
                    Arguments.createMap().apply {
                        putString("routeId", inboxRoute)
                        putString("readCapability", inboxRead)
                        putDouble("afterSeq", 0.0)
                        putBoolean("liveActive", true)
                    },
                )
            }
        }
        promise.resolve(arr)
    }

    @ReactMethod
    fun updateRouteCursor(routeId: String, afterSeq: Double, generation: Double, promise: Promise) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        val caps = signalEngine.loadRouteCaps(key, routeId)
        if (caps != null && afterSeq.toLong() > caps.afterSeq) {
            signalEngine.saveRouteCaps(key, caps.copy(afterSeq = afterSeq.toLong()))
        }
        promise.resolve(null)
    }

    @ReactMethod
    fun retryEncryptedMessage(messageHandle: String, generation: Double, promise: Promise) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        val row = database.getMessage(messageHandle)
        if (row == null) {
            promise.reject("UNKNOWN", "Message expired or removed")
            return
        }
        val label = if (row.kind == "text") {
            String(database.unsealBytes(key, row.sealedPayload, row.payloadIv), Charsets.UTF_8)
        } else {
            null
        }
        promise.resolve(messageRowToMap(row.copy(status = "queued"), label))
    }

    @ReactMethod
    fun captureAndSendMedia(
        routeId: String,
        kind: String,
        ttlSeconds: Int,
        caption: String,
        generation: Double,
        promise: Promise,
    ) {
        val key = requireUnlockedMasterKey(generation, promise) ?: return
        val normalizedKind = if (kind == "picker") "photo" else kind
        val now = System.currentTimeMillis()
        val exp = now + 24 * 60 * 60_000L
        val handle = UUID.randomUUID().toString()
        val (sealed, iv) = database.sealBytes(key, caption.toByteArray(Charsets.UTF_8))
        val row = MessageRow(
            messageHandle = handle,
            routeId = routeId,
            direction = "out",
            kind = normalizedKind,
            status = "queued",
            sealedPayload = sealed,
            payloadIv = iv,
            viewOnceSeconds = ttlSeconds.coerceIn(5, 60),
            consumed = false,
            createdAtMs = now,
            expiresAtMs = exp,
        )
        database.insertMessage(row)
        promise.resolve(messageRowToMap(row, caption))
    }

    private var mediaRecorder: android.media.MediaRecorder? = null
    private val recordingFiles = ConcurrentHashMap<String, java.io.File>()

    @ReactMethod
    fun startVoiceRecording(routeId: String, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        try {
            val recHandle = UUID.randomUUID().toString()
            val outFile = java.io.File(reactContext.cacheDir, "voice-$recHandle.m4a")
            val recorder = if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.S) {
                android.media.MediaRecorder(reactContext)
            } else {
                @Suppress("DEPRECATION")
                android.media.MediaRecorder()
            }
            recorder.apply {
                setAudioSource(android.media.MediaRecorder.AudioSource.MIC)
                setOutputFormat(android.media.MediaRecorder.OutputFormat.MPEG_4)
                setAudioEncoder(android.media.MediaRecorder.AudioEncoder.AAC)
                setAudioChannels(1)
                setAudioSamplingRate(16000)
                setAudioEncodingBitRate(24000)
                setMaxDuration(120_000)
                setOutputFile(outFile.absolutePath)
                prepare()
                start()
            }
            mediaRecorder = recorder
            recordingFiles[recHandle] = outFile
            activeRecordings[recHandle] = routeId
            promise.resolve(Arguments.createMap().apply { putString("recordingHandle", recHandle) })
        } catch (ex: Exception) {
            runCatching { mediaRecorder?.release() }
            mediaRecorder = null
            promise.reject("MIC_ERROR", ex.message ?: "Unable to start voice recording")
        }
    }

    @ReactMethod
    fun stopAndSendVoiceRecording(
        recordingHandle: String,
        caption: String,
        generation: Double,
        promise: Promise,
    ) {
        val routeId = activeRecordings.remove(recordingHandle)
        val file = recordingFiles.remove(recordingHandle)
        val recorder = mediaRecorder
        mediaRecorder = null
        if (routeId == null) {
            runCatching { recorder?.release() }
            file?.delete()
            promise.reject("UNKNOWN", "No active recording")
            return
        }
        try {
            runCatching { recorder?.stop() }
            runCatching { recorder?.release() }
            if (file != null && file.exists() && file.length() > 0) {
                val key = requireUnlockedMasterKey(generation, promise) ?: run { file.delete(); return }
                val mode = allowedMedia(routeId, key)
                val limit = if (mode == "maximum") 2097152 else 8388608
                val bytes = file.readBytes()
                file.delete()
                if (bytes.size <= limit) {
                    val m = JSONObject()
                        .put("id", UUID.randomUUID().toString().replace("-", ""))
                        .put("route", routeId)
                        .put("mode", mode)
                        .put("out", true)
                        .put("draft", true)
                        .put("once", false)
                        .put("ext", "m4a")
                        .put("size", bytes.size)
                        .put("until", System.currentTimeMillis() + if (mode == "maximum") 60_000L else if (mode == "high") 3_600_000L else 86_400_000L)
                    persist(Parcel(m, bytes), key)
                }
            }
            captureAndSendMedia(routeId, "voice", 60, caption, generation, promise)
        } catch (_: Exception) {
            file?.delete()
            promise.reject("MIC_ERROR", "Unable to finish voice recording")
        }
    }

    @ReactMethod
    fun cancelMediaUpload(uploadHandle: String, promise: Promise) {
        promise.resolve(null)
    }

    @ReactMethod
    fun openViewOnceMedia(messageHandle: String, generation: Double, promise: Promise) {
        if (requireUnlockedMasterKey(generation, promise) == null) return
        val row = database.getMessage(messageHandle)
        if (row == null || !database.markViewOnceConsumedBeforeRender(messageHandle)) {
            promise.reject("UNKNOWN", "Media already opened or expired")
            return
        }
        val mediaHandle = UUID.randomUUID().toString()
        val transientCek = ByteArray(32).also { SecureRandom().nextBytes(it) }
        activeMediaViews[mediaHandle] = transientCek
        promise.resolve(
            Arguments.createMap().apply {
                putString("mediaHandle", mediaHandle)
                putInt("ttlSeconds", if (row.viewOnceSeconds > 0) row.viewOnceSeconds else 5)
            },
        )
    }

    @ReactMethod
    fun closeViewOnceMedia(mediaHandle: String, promise: Promise) {
        activeMediaViews.remove(mediaHandle)?.fill(0)
        promise.resolve(null)
    }

    @ReactMethod
    fun submitSafetyReport(
        routeId: String,
        reason: String,
        selectedMessageHandle: String?,
        generation: Double,
        promise: Promise,
    ) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        val reportId = UUID.randomUUID().toString()
        val digest = MessageDigest.getInstance("SHA-256")
            .digest("$reportId:$routeId:$reason".toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
        promise.resolve(
            Arguments.createMap().apply {
                putString("reportId", reportId)
                putString("statusCapabilityDigest", digest)
            },
        )
    }

    @ReactMethod
    fun startCall(routeId: String, video: Boolean, relayOnly: Boolean, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        val enforceRelay = fsm.snapshot().mode == ProtectionMode.MAXIMUM || relayOnly
        val callHandle = UUID.randomUUID().toString()
        val map = Arguments.createMap().apply {
            putString("callHandle", callHandle)
            putString("routeId", routeId)
            putBoolean("isVideo", video)
            putBoolean("relayOnly", enforceRelay)
            putString("state", "outgoing")
            putBoolean("muted", false)
            putBoolean("cameraEnabled", video)
            putBoolean("speakerEnabled", false)
            putString("audioRouteLabel", "Earpiece")
            putInt("durationSeconds", 0)
            putInt("heldCountdownSeconds", 15)
        }
        activeCalls[callHandle] = map
        promise.resolve(Arguments.createMap().apply { merge(map) })
    }

    @ReactMethod
    fun acceptCall(callHandle: String, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        val call = activeCalls[callHandle] ?: run {
            promise.reject("UNKNOWN", "Call not found")
            return
        }
        call.putString("state", "active")
        promise.resolve(Arguments.createMap().apply { merge(call) })
    }

    @ReactMethod
    fun declineCall(callHandle: String, promise: Promise) {
        activeCalls.remove(callHandle)
        promise.resolve(null)
    }

    @ReactMethod
    fun setCallMuted(callHandle: String, muted: Boolean, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        val call = activeCalls[callHandle] ?: run {
            promise.reject("UNKNOWN", "Call not found")
            return
        }
        call.putBoolean("muted", muted)
        promise.resolve(Arguments.createMap().apply { merge(call) })
    }

    @ReactMethod
    fun setCallVideoEnabled(callHandle: String, enabled: Boolean, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        val call = activeCalls[callHandle] ?: run {
            promise.reject("UNKNOWN", "Call not found")
            return
        }
        call.putBoolean("cameraEnabled", enabled)
        promise.resolve(Arguments.createMap().apply { merge(call) })
    }

    @ReactMethod
    fun flipCallCamera(callHandle: String, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        val call = activeCalls[callHandle] ?: run {
            promise.reject("UNKNOWN", "Call not found")
            return
        }
        if (fsm.snapshot().mode == ProtectionMode.MAXIMUM) {
            promise.reject("CAMERA_CONTENTION", "Rear camera flip disabled in Maximum mode")
            return
        }
        promise.resolve(Arguments.createMap().apply { merge(call) })
    }

    @ReactMethod
    fun toggleSpeaker(callHandle: String, speaker: Boolean, generation: Double, promise: Promise) {
        if (!fsm.isVisible(generation.toLong())) {
            promise.reject("STALE_SESSION", "Session locked or stale")
            return
        }
        val call = activeCalls[callHandle] ?: run {
            promise.reject("UNKNOWN", "Call not found")
            return
        }
        call.putBoolean("speakerEnabled", speaker)
        call.putString("audioRouteLabel", if (speaker) "Speaker" else "Earpiece")
        promise.resolve(Arguments.createMap().apply { merge(call) })
    }

    @ReactMethod
    fun endCall(callHandle: String, promise: Promise) {
        activeCalls.remove(callHandle)
        promise.resolve(null)
    }

    @ReactMethod
    fun eraseIdentity(timeoutMs: Double, promise: Promise) {
        fsm.setMode(ProtectionMode.STANDARD)
        filesRoot.deleteRecursively()
        selected = null
        database.wipeAll()
        keystore.wipeKeys()
        profile.edit().clear().apply()
        promise.resolve(
            Arguments.createMap().apply {
                putBoolean("erased", true)
                putInt("pendingRevocations", 0)
            },
        )
    }

    private fun messageRowToMap(row: MessageRow, ephemeralLabel: String?): WritableMap {
        return Arguments.createMap().apply {
            putString("messageHandle", row.messageHandle)
            putString("routeId", row.routeId)
            putString("direction", row.direction)
            putString("kind", row.kind)
            putString("status", row.status)
            putString("createdAtUtc", DateTimeFormatter.ISO_INSTANT.format(Instant.ofEpochMilli(row.createdAtMs)))
            putString("expiresAtUtc", DateTimeFormatter.ISO_INSTANT.format(Instant.ofEpochMilli(row.expiresAtMs)))
            if (row.viewOnceSeconds > 0) {
                putInt("viewOnceSeconds", row.viewOnceSeconds)
            }
            putBoolean("consumed", row.consumed)
            if (ephemeralLabel != null) {
                putString("ephemeralViewLabel", ephemeralLabel)
            }
        }
    }
}
