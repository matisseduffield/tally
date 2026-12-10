package com.matisseduffield.tally.updates

import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.activity.ComponentActivity
import com.google.android.play.core.appupdate.AppUpdateManagerFactory
import com.google.android.play.core.install.model.UpdateAvailability
import org.json.JSONObject

/**
 * Updates come only from Google Play. When Play has a newer version, a plain
 * prompt offers to open Tally's Google Play page, where the person updates as
 * they would any app. The app never downloads or installs anything itself.
 * "Not now" leaves that version alone for three days.
 */
@Suppress("UNUSED_PARAMETER")
class AppUpdates(private val activity: ComponentActivity, send: (JSONObject) -> Unit) {
    private companion object {
        const val CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000L
        const val SNOOZE_MS = 3 * 24 * 60 * 60 * 1000L
    }

    // Lazy: this is made while MainActivity is still being built, before it has a Context.
    private val prefs by lazy { activity.getSharedPreferences("updates", Context.MODE_PRIVATE) }
    private var lastCheck = 0L
    private var promptOpen = false

    /** Call from onCreate. */
    @Suppress("UNUSED_PARAMETER")
    fun start(firstCreate: Boolean) = Unit

    fun onPageReady() = Unit
    fun installPending() = Unit
    fun checkNow() = Unit

    fun onResume() {
        val now = System.currentTimeMillis()
        if (promptOpen || now - lastCheck < CHECK_INTERVAL_MS) return
        lastCheck = now
        runCatching {
            AppUpdateManagerFactory.create(activity).appUpdateInfo.addOnSuccessListener { info ->
                if (promptOpen || activity.isFinishing) return@addOnSuccessListener
                if (info.updateAvailability() != UpdateAvailability.UPDATE_AVAILABLE) return@addOnSuccessListener
                val code = info.availableVersionCode()
                if (code == prefs.getInt("skipped", 0) &&
                    System.currentTimeMillis() - prefs.getLong("skippedAt", 0L) < SNOOZE_MS
                ) return@addOnSuccessListener
                offer(code)
            }
        }
    }

    private fun offer(code: Int) {
        promptOpen = true
        AlertDialog.Builder(activity)
            .setTitle("Update available")
            .setMessage("A new version of Tally is available on Google Play.")
            .setPositiveButton("Update") { _, _ -> openStore() }
            .setNegativeButton("Not now") { _, _ ->
                prefs.edit().putInt("skipped", code).putLong("skippedAt", System.currentTimeMillis()).apply()
            }
            .setOnDismissListener { promptOpen = false }
            .show()
    }

    private fun openStore() {
        val id = activity.packageName
        val play = Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=$id")).setPackage("com.android.vending")
        try {
            activity.startActivity(play)
        } catch (_: ActivityNotFoundException) {
            runCatching { activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://play.google.com/store/apps/details?id=$id"))) }
        }
    }
}
