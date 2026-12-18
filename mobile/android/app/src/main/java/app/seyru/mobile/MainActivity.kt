package app.seyru.mobile

import android.graphics.Color
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import com.facebook.react.ReactActivity
import com.facebook.react.ReactActivityDelegate
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint.fabricEnabled
import com.facebook.react.defaults.DefaultReactActivityDelegate

class MainActivity : ReactActivity() {
    private var nativeCoverView: View? = null

    override fun getMainComponentName(): String = "Seyru"

    override fun createReactActivityDelegate(): ReactActivityDelegate =
        DefaultReactActivityDelegate(this, mainComponentName, fabricEnabled)

    override fun onCreate(savedInstanceState: Bundle?) {
        installSplashScreen()
        super.onCreate(savedInstanceState)

        // S03: Block screenshots, screen recording, and recents preview on Android
        window.setFlags(
            WindowManager.LayoutParams.FLAG_SECURE,
            WindowManager.LayoutParams.FLAG_SECURE,
        )

        // S02: Install native #071719 cover above content before React renders
        val root = window.decorView.findViewById<ViewGroup>(android.R.id.content)
        root.filterTouchesWhenObscured = true
        nativeCoverView = View(this).apply {
            setBackgroundColor(Color.parseColor("#071719"))
            visibility = View.GONE
            isClickable = true
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        }
        root.addView(nativeCoverView)
    }

    fun setPrivacyCoverVisible(visible: Boolean) {
        runOnUiThread {
            nativeCoverView?.visibility = if (visible) View.VISIBLE else View.GONE
        }
    }
}
