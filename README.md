# Chat P2P cifrado

Chat de grupo en el navegador, cifrado de extremo a extremo y sin servidor de mensajes.

**Pruébalo:** https://jonecheverria.github.io/chat-p2p-cifrado/

## Uso

```sh
npm install      # solo hace falta para regenerar el bundle
npm start        # sirve public/ en http://localhost:8080
```

1. Escribe tu nombre y pulsa **Crear sala nueva**.
2. Pulsa **Copiar enlace de invitación** y envíalo por un canal de confianza.
3. Quien abra el enlace entra en la sala. Comparad las **huellas** por otro canal.

Para usarlo entre equipos distintos, publica la carpeta `public/` en cualquier
hosting estático con HTTPS (GitHub Pages, Netlify…). El hosting solo sirve los
archivos: nunca ve el secreto (va en el `#` del enlace) ni los mensajes.

## Cómo funciona

- **Secreto de sala**: 256 bits aleatorios en el fragmento `#` del enlace.
  De él se derivan (HKDF-SHA256) el identificador de sala, la contraseña de
  señalización y la clave de mensajes. Ver `public/crypto.js`.
- **Descubrimiento**: [Trystero](https://github.com/dmotz/trystero) publica las
  ofertas WebRTC, cifradas con la contraseña derivada, en relés públicos de Nostr.
  Los relés solo ven datos cifrados bajo un identificador aleatorio.
- **Transporte**: WebRTC en malla (cada par conectado directamente con los demás),
  cifrado con DTLS. Trystero verifica la identidad de cada par contra la huella
  del certificado DTLS, lo que impide que un relé haga de intermediario (MITM).
- **Mensajes**: además, cada mensaje se cifra con AES-256-GCM y la clave de sala.
  Los mensajes manipulados o de otra sala se descartan.
- **Identidad efímera**: cada sesión genera un par de claves nuevo; no se guarda
  ninguna clave en el navegador.

## Limitaciones

- Solo se reciben los mensajes enviados mientras estás conectado; no hay historial.
- Cualquiera que tenga el enlace puede entrar y leer: trátalo como una contraseña.
- La clave de sala es fija, así que no hay *forward secrecy* entre mensajes
  (las sesiones DTLS sí la tienen).
- Con NAT muy restrictivos (algunas redes móviles o corporativas) la conexión
  directa puede fallar: configura un servidor TURN (ver abajo).
- Una malla completa funciona bien hasta unas decenas de participantes.

## Servidor TURN (opcional)

Si dos participantes no consiguen conectar, abre **Opciones de conexión** en la
pantalla de inicio e indica la URL, el usuario y la contraseña de un servidor TURN
(propio con [coturn](https://github.com/coturn/coturn), o de un proveedor como
Metered, Twilio o Cloudflare). Basta con que lo configure uno de los dos.

- El TURN solo reenvía tráfico DTLS cifrado: no puede leer los mensajes.
- La configuración se guarda solo en ese navegador (`localStorage`) y no viaja
  en el enlace de invitación.
- **Usar siempre el TURN** fuerza que todo pase por el relé, de modo que los demás
  participantes no ven tu IP (a cambio de algo más de latencia).

## Desarrollo

`public/vendor/trystero.js` se genera con `npm run build` a partir de la versión
fijada en `package.json`. Va empaquetado en local, sin CDN, para que nadie
pueda inyectar código en la página.
