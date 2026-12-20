package com.personal.pinterestcleaner

import android.app.Activity
import android.content.Intent
import android.os.Bundle

/**
 * Los accesos directos del icono abren su actividad reiniciando la tarea. Esta
 * actividad intermedia vive en otra tarea: lo que se reinicia es ella, y solo
 * pide a la app (ya abierta) que muestre los Ajustes, sin recargar Pinterest.
 */
class SettingsShortcutActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        startActivity(
            Intent(this, MainActivity::class.java)
                .setAction(MainActivity.ACTION_SETTINGS)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        )
        finish()
        overridePendingTransition(0, 0)
    }
}
