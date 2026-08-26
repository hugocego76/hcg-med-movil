# HCG MED Móvil

Visor instalable, sin conexión y de solo lectura para archivos `.hcgmobile` creados por HCG MED.

## Seguridad

- El archivo se cifra con AES-256-GCM.
- La clave se deriva con PBKDF2-SHA256 y no se guarda.
- IndexedDB conserva únicamente la copia cifrada.
- Los datos descifrados permanecen en memoria y se eliminan al bloquear.
- El visor se bloquea después de 10 minutos sin actividad o 2 minutos en segundo plano.
- No contiene funciones para modificar o sincronizar cambios hacia la base principal.

## Publicación

La carpeta `mobile` es una aplicación web estática. Debe publicarse mediante HTTPS para poder instalarse y trabajar sin conexión. El sitio no contiene datos clínicos; cada usuario importa localmente su archivo cifrado.
