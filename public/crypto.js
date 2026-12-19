// Capa de cifrado de la aplicación (WebCrypto).
//
// Todo se deriva de un único secreto de sala de 256 bits que viaja en el
// fragmento (#) del enlace de invitación. El fragmento nunca se envía a ningún
// servidor, así que solo quien tenga el enlace puede derivar las claves.

const enc = new TextEncoder()
const dec = new TextDecoder()
const SALT = enc.encode('chat-p2p-cifrado/v1')
const AAD = enc.encode('chat-p2p-cifrado/msg/v1')
export const SECRET_BYTES = 32

export const b64u = {
  encode: bytes =>
    btoa(String.fromCharCode(...bytes))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, ''),
  decode: str =>
    Uint8Array.from(
      atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4)),
      c => c.charCodeAt(0)
    )
}

const toHex = bytes => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('')

export const generateSecret = () => b64u.encode(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)))

export const isValidSecret = secret => {
  if (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(secret)) return false
  try {
    return b64u.decode(secret).length === SECRET_BYTES
  } catch {
    return false
  }
}

// Deriva, a partir del secreto, tres valores independientes (HKDF-SHA256):
//  - roomId:   nombre público de la sala en los relés de señalización
//  - password: contraseña con la que Trystero cifra la señalización
//  - msgKey:   clave AES-256-GCM con la que ciframos cada mensaje
export async function deriveRoom(secret) {
  const ikm = await crypto.subtle.importKey('raw', b64u.decode(secret), 'HKDF', false, [
    'deriveBits',
    'deriveKey'
  ])
  const params = info => ({name: 'HKDF', hash: 'SHA-256', salt: SALT, info: enc.encode(info)})

  const roomId = toHex(await crypto.subtle.deriveBits(params('room-id'), ikm, 128))
  const password = b64u.encode(
    new Uint8Array(await crypto.subtle.deriveBits(params('signal-password'), ikm, 256))
  )
  const msgKey = await crypto.subtle.deriveKey(
    params('message-key'),
    ikm,
    {name: 'AES-GCM', length: 256},
    false,
    ['encrypt', 'decrypt']
  )
  return {roomId, password, msgKey}
}

// Devuelve iv (12 bytes) || texto cifrado con etiqueta de autenticación.
export async function seal(key, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = await crypto.subtle.encrypt(
    {name: 'AES-GCM', iv, additionalData: AAD},
    key,
    enc.encode(JSON.stringify(obj))
  )
  const out = new Uint8Array(12 + ct.byteLength)
  out.set(iv)
  out.set(new Uint8Array(ct), 12)
  return out
}

// Lanza una excepción si el mensaje fue manipulado o no es de esta sala.
export async function open(key, data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
  if (bytes.length < 12 + 16) throw new Error('mensaje demasiado corto')
  const pt = await crypto.subtle.decrypt(
    {name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: AAD},
    key,
    bytes.subarray(12)
  )
  return JSON.parse(dec.decode(pt))
}

// Huella corta y legible de una identidad para comprobarla por otro canal.
export async function fingerprint(userId) {
  const h = toHex(await crypto.subtle.digest('SHA-256', enc.encode(userId)))
  return h.slice(0, 16).toUpperCase().match(/.{4}/g).join(' ')
}
