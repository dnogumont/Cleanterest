package com.personal.pinterestcleaner

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.provider.Settings
import android.view.Gravity
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView

class MainActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val padding = (22 * resources.displayMetrics.density).toInt()
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(padding, padding * 2, padding, padding)
            gravity = Gravity.TOP
        }

        val title = TextView(this).apply {
            text = "Pinterest Cleaner"
            textSize = 27f
            setTextColor(0xFF202124.toInt())
        }
        val subtitle = TextView(this).apply {
            text = "Filtro personal de publicaciones patrocinadas"
            textSize = 16f
            setTextColor(0xFF5F6368.toInt())
            setPadding(0, padding / 3, 0, padding)
        }
        val status = TextView(this).apply {
            text = "La versión inicial detecta etiquetas como «Patrocinado», «Publicidad» y «Sponsored» y trata de cubrir la tarjeta correspondiente."
            textSize = 15f
            setTextColor(0xFF303030.toInt())
            setPadding(0, 0, 0, padding)
        }
        val button = Button(this).apply {
            text = "Configurar permiso de accesibilidad"
            setOnClickListener { startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)) }
        }
        val note = TextView(this).apply {
            text = "Para usarlo: activa «Filtro de publicidad de Pinterest» en Accesibilidad. Después vuelve aquí y abre Pinterest. Puedes desactivarlo en el mismo menú.\n\nPrivacidad: el servicio solo analiza la interfaz visible de Pinterest. No lee mensajes ni contraseñas y no envía datos a Internet."
            textSize = 14f
            setTextColor(0xFF5F6368.toInt())
            setPadding(0, padding, 0, 0)
        }
        layout.addView(title)
        layout.addView(subtitle)
        layout.addView(status)
        layout.addView(button, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        layout.addView(note)
        setContentView(layout)
    }
}
