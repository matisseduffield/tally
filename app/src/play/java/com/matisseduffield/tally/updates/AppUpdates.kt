package com.matisseduffield.tally.updates

import android.app.Activity
import android.content.Context
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import com.google.android.play.core.appupdate.AppUpdateManagerFactory
import com.google.android.play.core.appupdate.AppUpdateOptions
import com.google.android.play.core.install.model.AppUpdateType
import com.google.android.play.core.install.model.InstallStatus
import com.google.android.play.core.install.model.UpdateAvailability
import org.json.JSONObject

/**
 * Play builds: Google Play's own update prompt (in-app updates, flexible). When
 * Play has a newer version, Play shows its sheet; the update downloads through
 * Play while the app stays in use, and installs once the app is out of sight.
 * "No thanks" leaves that version alone for three days.
 */
@Suppress("UNUSED_PARAMETER")
class AppUpdates(private val activity: ComponentActivity, send: (JSONObject) -> Unit) {
    private companion object {
        const val CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000L
        const val SNOOZE_MS = 3 * 24 * 60 * 60 * 1000L
    }

    private val manager = AppUpdateManagerFactory.create(activity)
    private val prefs = activity.getSharedPreferences("updates", Context.MODE_PRIVATE)
    private var lastCheck = 0L
    private var offered = 0
    private var asking = false

    private val prompt = activity.registerForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) { result ->
        asking = false
        if (result.resultCode != Activity.RESULT_OK) {
            prefs.edit().putInt("skipped", offered).putLong("skippedAt", System.currentTimeMillis()).apply()
        }
    }

    /** Call from onCreate. */
    @Suppress("UNUSED_PARAMETER")
    fun start(firstCreate: Boolean) {
        activity.lifecycle.addObserver(object : DefaultLifecycleObserver {
            // A downloaded update installs while the app is out of sight, so it never
            // cuts into what someone is doing. Not on a rotation or theme change.
            override fun onStop(owner: LifecycleOwner) {
                if (activity.isChangingConfigurations) return
                manager.appUpdateInfo.addOnSuccessListener { info ->
                    if (info.installStatus() == InstallStatus.DOWNLOADED) manager.completeUpdate()
                }
            }
        })
    }

    fun onResume() {
        val now = System.currentTimeMillis()
        if (asking || now - lastCheck < CHECK_INTERVAL_MS) return
        lastCheck = now
        manager.appUpdateInfo.addOnSuccessListener { info ->
            if (asking || activity.isFinishing) return@addOnSuccessListener
            if (info.updateAvailability() != UpdateAvailability.UPDATE_AVAILABLE ||
                !info.isUpdateTypeAllowed(AppUpdateType.FLEXIBLE)
            ) return@addOnSuccessListener
            val code = info.availableVersionCode()
            if (code == prefs.getInt("skipped", 0) && now - prefs.getLong("skippedAt", 0L) < SNOOZE_MS) return@addOnSuccessListener
            offered = code
            asking = manager.startUpdateFlowForResult(info, prompt, AppUpdateOptions.newBuilder(AppUpdateType.FLEXIBLE).build())
        }
    }

    // The page's update card and Check for updates belong to the GitHub copy; Play has its own.
    fun onPageReady() = Unit
    fun installPending() = Unit
    fun checkNow() = Unit
}
