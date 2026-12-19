# Cleanterest

<img src="docs/icon.png" width="96" alt="Icono de Cleanterest">

App Android de **uso personal** para usar Pinterest sin publicidad.

Abre Pinterest web dentro de la app con tu cuenta e intercepta los datos del feed **antes de que se pinten**: los pines promocionados se eliminan del feed, sin cuadrados ni huecos. Todo lo demás funciona igual que en la web: guardar pines, tableros, buscar, comentar, subir pines…

No necesita permisos especiales (solo Internet), no modifica la app oficial de Pinterest y no envía datos a ningún sitio.

## Funciones

- Quita los pines promocionados del inicio, las búsquedas y las sugerencias.
- Filtro de palabras: oculta los pines cuyo título o descripción contenga las palabras que elijas.
- Bloquea los rastreadores publicitarios (Google Ads y la etiqueta de conversión de Pinterest).
- Ignora los avisos de «Abrir en la app».
- Quita el carrusel publicitario de la pantalla de Buscar.
- Mantén pulsado un pin: Guardar (abre el pin y pulsa Guardar), Descargar a máxima resolución (en Imágenes/Cleanterest) y Compartir.
- Modo oscuro sin fogonazos: si Pinterest tarda en ponerse oscuro, la app oscurece la página mientras tanto.
- Ajustes (quitar publicidad y palabras bloqueadas): mantén pulsado el icono de la app y elige «Ajustes».
- Barras del sistema del mismo color que la página y modo oscuro automático, como la app oficial.

## Descargar la APK

Cada push a `main` compila la APK automáticamente: pestaña **Actions** → última ejecución → artefacto `PinterestCleaner-debug`.

## Uso

1. Instala la APK (permite «orígenes desconocidos» si Android lo pide).
2. Abre **Cleanterest** e inicia sesión en Pinterest con **correo y contraseña**. Google no permite iniciar sesión con su botón dentro de apps de este tipo: si tu cuenta es de Google, ponle una contraseña desde la web de Pinterest (Ajustes → Seguridad).
3. Úsalo como Pinterest normal.

## Cómo funciona

`app/src/main/assets/cleaner.js` se inyecta al inicio de cada página:

1. Intercepta las respuestas JSON de la API de Pinterest (`fetch` y `XMLHttpRequest`) y los datos iniciales incrustados en el HTML, y elimina los objetos marcados como promocionados (`is_promoted`, `promoter`…) o que contengan palabras bloqueadas.
2. Como red de seguridad, oculta en el DOM las tarjetas con una etiqueta de «Promocionado» / «Promoted» / «Patrocinado» que se hayan colado.

Si Pinterest cambia el formato de sus datos, puede que haya que actualizar estas reglas.

## Compilar en local

Requisitos: JDK 17+ y Android SDK 35.

```
./gradlew assembleDebug
```

La APK queda en `app/build/outputs/apk/debug/app-debug.apk`.

## Créditos

El icono usa la fuente [Pacifico](https://fonts.google.com/specimen/Pacifico), con licencia SIL Open Font License (ver `licenses/Pacifico-OFL.txt`).
