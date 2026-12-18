package com.personal.pinterestcleaner

import android.accessibilityservice.AccessibilityService
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Rect
import android.os.Build
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo

/**
 * First prototype: finds visible sponsored labels in Pinterest's accessibility tree
 * and places non-interactive accessibility overlays over their containing cards.
 * Detection depends on the text and bounds Pinterest exposes; it cannot guarantee
 * that every sponsored pin will be recognized on every app version.
 */
class PinterestFilterService : AccessibilityService() {
    private val overlays = mutableListOf<View>()
    private val sponsoredLabels = listOf(
        "patrocinado", "patrocinada", "promocionado", "promocionada",
        "publicidad", "anuncio", "contenido patrocinado",
        "sponsored", "promoted", "ad"
    )

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null) return
        if (event.packageName?.toString() != PINTEREST_PACKAGE) {
            clearOverlays()
            return
        }
        if (event.eventType !in WATCHED_EVENTS) return
        refreshOverlays()
    }

    override fun onInterrupt() = clearOverlays()

    override fun onDestroy() {
        clearOverlays()
        super.onDestroy()
    }

    private fun refreshOverlays() {
        clearOverlays()
        val root = rootInActiveWindow ?: return
        val cards = linkedMapOf<String, Rect>()
        collectSponsoredCards(root, cards)
        cards.values.forEach { rect -> addCover(rect) }
        root.recycleIfNeeded()
    }

    private fun collectSponsoredCards(node: AccessibilityNodeInfo, found: MutableMap<String, Rect>) {
        val text = buildString {
            node.text?.let { append(it).append(' ') }
            node.contentDescription?.let { append(it) }
        }.trim().lowercase()

        if (text.isNotBlank() && sponsoredLabels.any { label ->
                if (label == "ad") text == label else text.contains(label)
            }) {
            val cardBounds = findCardBounds(node)
            if (cardBounds.width() > 0 && cardBounds.height() > 0) {
                found["${cardBounds.left}:${cardBounds.top}:${cardBounds.right}:${cardBounds.bottom}"] = cardBounds
            }
        }

        for (i in 0 until node.childCount) {
            val child = node.getChild(i) ?: continue
            collectSponsoredCards(child, found)
            child.recycleIfNeeded()
        }
    }

    private fun findCardBounds(labelNode: AccessibilityNodeInfo): Rect {
        var current: AccessibilityNodeInfo? = AccessibilityNodeInfo.obtain(labelNode)
        var best = Rect()
        var depth = 0
        while (current != null && depth < 6) {
            val bounds = Rect()
            current.getBoundsInScreen(bounds)
            // Prefer a substantial ancestor, normally the pin/card container.
            if (best.isEmpty && bounds.width() >= dp(100) && bounds.height() >= dp(120)) best = bounds
            val parent = current.parent
            current.recycleIfNeeded()
            current = parent
            depth++
        }
        current?.recycleIfNeeded()
        return best
    }

    private fun addCover(bounds: Rect) {
        val screen = Rect(0, 0, resources.displayMetrics.widthPixels, resources.displayMetrics.heightPixels)
        val clipped = Rect(bounds)
        if (!clipped.intersect(screen) || clipped.height() < dp(80) || clipped.width() < dp(80)) return

        val cover = View(this).apply { setBackgroundColor(Color.WHITE) }
        val params = WindowManager.LayoutParams(
            clipped.width(), clipped.height(),
            WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or
                WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = clipped.left
            y = clipped.top
        }
        try {
            getSystemService(WindowManager::class.java).addView(cover, params)
            overlays.add(cover)
        } catch (_: Exception) {
            // A failed overlay should never interrupt Pinterest or the service.
        }
    }

    private fun clearOverlays() {
        val manager = getSystemService(WindowManager::class.java)
        overlays.forEach { view ->
            try { manager.removeView(view) } catch (_: Exception) { }
        }
        overlays.clear()
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    private fun AccessibilityNodeInfo.recycleIfNeeded() {
        if (Build.VERSION.SDK_INT < 33) @Suppress("DEPRECATION") recycle()
    }

    companion object {
        private const val PINTEREST_PACKAGE = "com.pinterest"
        private val WATCHED_EVENTS = setOf(
            AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED,
            AccessibilityEvent.TYPE_VIEW_SCROLLED,
            AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED,
            AccessibilityEvent.TYPE_VIEW_FOCUSED
        )
    }
}
