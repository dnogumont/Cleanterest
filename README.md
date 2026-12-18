# Cleanterest · Pinterest Cleaner

App Android de **uso personal** que intenta ocultar las publicaciones patrocinadas del feed de Pinterest. Es un servicio de accesibilidad en Kotlin: no modifica la app de Pinterest, no usa Internet y solo analiza la pantalla de `com.pinterest` mientras está abierta.

> Prototipo experimental. Detecta textos como «Patrocinado», «Publicidad», «Sponsored» o «Promoted» en el árbol de accesibilidad y tapa la tarjeta con un recuadro blanco. Si Pinterest cambia su interfaz o no expone esas etiquetas, puede fallar o dar falsos positivos.

## Descargar la APK

Cada push a `main` compila la APK automáticamente: ve a la pestaña **Actions**, abre la última ejecución y descarga el artefacto `PinterestCleaner-debug`. También puedes lanzarlo a mano con *Run workflow*.

## Instalar y activar

1. Instala la APK (permite «orígenes desconocidos» si Android lo pide).
2. Abre **Pinterest Cleaner** y pulsa «Configurar permiso de accesibilidad».
3. Activa «Filtro de publicidad de Pinterest».
4. Abre Pinterest.

En Android 13+ el interruptor puede salir gris: *Ajustes → Apps → Pinterest Cleaner → ⋮ → Permitir ajustes restringidos*.

## Compilar en local

Requisitos: JDK 17+ y Android SDK 35.

```
./gradlew assembleDebug
```

La APK queda en `app/build/outputs/apk/debug/app-debug.apk` (firmada con la clave de depuración, válida para instalarla tú mismo).

## Estructura

- `app/src/main/java/.../PinterestFilterService.kt`: servicio de accesibilidad que detecta y cubre los anuncios.
- `app/src/main/java/.../MainActivity.kt`: pantalla de ayuda con acceso a los ajustes de accesibilidad.
- `app/src/main/res/xml/accessibility_service_config.xml`: configuración del servicio.
