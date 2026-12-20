import {joinRoom} from './vendor/trystero.js'
import {deriveRoom, fingerprint, generateSecret, isValidSecret, open, seal} from './crypto.js'

const APP_ID = 'chat-p2p-cifrado/v1'
const MAX_TEXT = 4000
const MAX_NAME = 32

const $ = sel => document.querySelector(sel)
const els = {
  welcome: $('#welcome'),
  chat: $('#chat'),
  joinForm: $('#join-form'),
  name: $('#name'),
  joinBtn: $('#join-btn'),
  joinHint: $('#join-hint'),
  status: $('#status'),
  copyLink: $('#copy-link'),
  leave: $('#leave'),
  myFp: $('#my-fp'),
  peers: $('#peers'),
  peerCount: $('#peer-count'),
  messages: $('#messages'),
  typing: $('#typing'),
  sendForm: $('#send-form'),
  input: $('#input'),
  netOpts: $('#net-opts'),
  turnUrls: $('#turn-urls'),
  turnUser: $('#turn-user'),
  turnPass: $('#turn-pass'),
  turnOnly: $('#turn-only'),
  turnError: $('#turn-error')
}

let room = null
let key = null
let action = null
let myName = ''
const peers = new Map() // userId -> {name, fp}
const seenIds = new Set()

const TYPING_SEND_EVERY = 2500 // ms entre avisos de "escribiendo" mientras se teclea
const TYPING_TIMEOUT = 5000 // ms sin avisos tras los que se oculta el indicador
const MAX_RCPT_IDS = 100
const typingUsers = new Map() // userId -> temporizador
const myMsgs = new Map() // id -> {statusEl, recipients, delivered, read} (Map userId -> nombre)
const unread = [] // {userId, id} recibidos con la pestaña oculta
let lastTypingSent = 0

// ---------- Pantalla de bienvenida ----------

const secretFromHash = () => {
  const s = location.hash.slice(1)
  return isValidSecret(s) ? s : null
}

function renderWelcome() {
  const hasRoom = Boolean(secretFromHash())
  els.joinBtn.textContent = hasRoom ? 'Unirse a la sala' : 'Crear sala nueva'
  els.joinHint.textContent = hasRoom
    ? 'Has abierto un enlace de invitación.'
    : 'Se creará una sala con un secreto aleatorio. Comparte el enlace solo con quien quieras.'
}

els.name.value = localStorage.getItem('chat-name') || ''
renderWelcome()
window.addEventListener('hashchange', () => {
  if (!room) renderWelcome()
})

// ---------- Servidor TURN (opcional, solo en este navegador) ----------

const TURN_KEY = 'chat-turn'
let net = {urls: [], username: '', credential: '', relayOnly: false}

function loadNetOpts() {
  try {
    const saved = JSON.parse(localStorage.getItem(TURN_KEY))
    if (saved && Array.isArray(saved.urls)) net = {...net, ...saved}
  } catch {}
  els.turnUrls.value = net.urls.join(' ')
  els.turnUser.value = net.username
  els.turnPass.value = net.credential
  els.turnOnly.checked = net.relayOnly
  if (net.urls.length) els.netOpts.open = true
}

// Lee y valida el formulario. Devuelve un mensaje de error o null.
function readNetOpts() {
  const urls = els.turnUrls.value.split(/[\s,]+/).filter(Boolean)
  const bad = urls.find(u => !/^turns?:[^\s]+$/i.test(u))
  if (bad) return `«${bad}» no es una URL TURN válida (debe empezar por turn: o turns:).`
  const username = els.turnUser.value.trim()
  const credential = els.turnPass.value
  const relayOnly = els.turnOnly.checked
  if (urls.length && (!username || !credential)) return 'El servidor TURN necesita usuario y contraseña.'
  if (relayOnly && !urls.length) return 'Para usar siempre el TURN, indica antes un servidor.'
  net = {urls, username, credential, relayOnly}
  if (urls.length) localStorage.setItem(TURN_KEY, JSON.stringify(net))
  else localStorage.removeItem(TURN_KEY)
  return null
}

function rtcOptions() {
  if (!net.urls.length) return {}
  const opts = {turnConfig: [{urls: net.urls, username: net.username, credential: net.credential}]}
  // Solo candidatos de relé: los demás pares nunca ven nuestra IP, solo la del TURN.
  if (net.relayOnly) opts.rtcConfig = {iceTransportPolicy: 'relay'}
  return opts
}

loadNetOpts()

els.joinForm.addEventListener('submit', async e => {
  e.preventDefault()
  myName = els.name.value.trim().slice(0, MAX_NAME)
  if (!myName) return
  const netError = readNetOpts()
  els.turnError.textContent = netError ?? ''
  els.turnError.hidden = !netError
  if (netError) {
    els.netOpts.open = true
    return
  }
  localStorage.setItem('chat-name', myName)

  let secret = secretFromHash()
  if (!secret) {
    secret = generateSecret()
    history.replaceState(null, '', '#' + secret)
  }
  els.joinBtn.disabled = true
  try {
    await enterRoom(secret)
  } catch (err) {
    console.error(err)
    els.joinHint.textContent = 'No se pudo entrar en la sala: ' + err.message
    els.joinBtn.disabled = false
  }
})

// ---------- Sala ----------

async function enterRoom(secret) {
  const derived = await deriveRoom(secret)
  key = derived.msgKey

  room = joinRoom(
    {
      appId: APP_ID,
      password: derived.password,
      identity: 'none', // identidad efímera: no se guarda ninguna clave en el navegador
      maxReceiveBytes: 64 * 1024,
      ...rtcOptions()
    },
    derived.roomId
  )
  action = room.makeAction('e2e')

  els.welcome.hidden = true
  els.chat.hidden = false
  setStatus('Buscando pares…')
  systemMsg('Has entrado en la sala cifrada. Comparte el enlace de invitación por un canal de confianza.')
  if (net.relayOnly) systemMsg('Todo el tráfico pasa por tu servidor TURN: los demás no ven tu IP.')
  else if (net.urls.length) systemMsg('Servidor TURN configurado como respaldo si falla la conexión directa.')

  room.onError(err => {
    console.warn('[trystero]', err)
    if (err.code === 'relay-failed') setStatus('Sin conexión con los relés de señalización')
    else if (err.code === 'decrypt-failed') systemMsg('Un par con un secreto distinto intentó conectarse.')
    else if (err.code === 'peer-connect-failed')
      systemMsg(
        err.turnConfigured
          ? 'No se pudo conectar con un par ni a través del TURN: revisa la URL, el usuario y la contraseña.'
          : 'No se pudo conectar directamente con un par (NAT restrictivo). ' +
              'Configurar un servidor TURN en «Opciones de conexión» suele resolverlo.'
      )
  })

  room.onUserJoin(async ({userId}) => {
    peers.set(userId, {name: null, fp: await fingerprint(userId)})
    renderPeers()
    send({t: 'hello', name: myName}, userId)
  })

  room.onUserLeave(({userId}) => {
    const p = peers.get(userId)
    if (p) {
      peers.delete(userId)
      clearTyping(userId)
      renderPeers()
      systemMsg(`${p.name ?? 'Un par'} ha salido.`)
    }
  })

  action.onMessage(async (data, {userId}) => {
    let msg
    try {
      msg = await open(key, data)
    } catch {
      console.warn('Mensaje descartado: no se pudo descifrar/autenticar', userId)
      return
    }
    handleMessage(userId, msg)
  })

  const self = await room.getSelf()
  els.myFp.textContent = await fingerprint(self.userId)
}

async function send(obj, target = null) {
  if (!action) return
  const sealed = await seal(key, obj)
  await action.send(sealed, target ? {target} : undefined)
}

function handleMessage(userId, msg) {
  if (!msg || typeof msg !== 'object') return
  let p = peers.get(userId)
  if (!p) return // solo aceptamos mensajes de pares conectados y verificados

  if (msg.t === 'hello' && typeof msg.name === 'string') {
    const name = msg.name.trim().slice(0, MAX_NAME) || 'Anónimo'
    const isNew = p.name === null
    const old = p.name
    p.name = name
    renderPeers()
    if (isNew) systemMsg(`${name} se ha unido · huella ${p.fp}`)
    else if (old !== name) systemMsg(`${old} ahora se llama ${name}`)
    return
  }

  if (
    msg.t === 'msg' &&
    typeof msg.text === 'string' &&
    typeof msg.id === 'string' &&
    typeof msg.ts === 'number'
  ) {
    if (seenIds.has(msg.id)) return // protección contra repeticiones
    seenIds.add(msg.id)
    clearTyping(userId)
    chatMsg({name: p.name ?? 'Anónimo', fp: p.fp, text: msg.text.slice(0, MAX_TEXT), ts: msg.ts, mine: false})
    send({t: 'rcpt', s: 'd', ids: [msg.id]}, userId).catch(() => {})
    unread.push({userId, id: msg.id})
    flushReads()
    return
  }

  if (msg.t === 'typing') {
    if (msg.stop === true) clearTyping(userId)
    else setTyping(userId)
    return
  }

  if (
    msg.t === 'rcpt' &&
    (msg.s === 'd' || msg.s === 'r') &&
    Array.isArray(msg.ids) &&
    msg.ids.length <= MAX_RCPT_IDS
  ) {
    for (const id of msg.ids) {
      const m = typeof id === 'string' && myMsgs.get(id)
      if (!m || !m.recipients.has(userId)) continue // solo mensajes míos enviados a ese par
      const name = p.name ?? 'Anónimo'
      m.delivered.set(userId, name)
      if (msg.s === 'r') m.read.set(userId, name)
      renderReceipt(m)
    }
  }
}

// ---------- Confirmaciones de lectura ----------

// Un mensaje cuenta como leído cuando la pestaña está visible.
function flushReads() {
  if (document.visibilityState !== 'visible' || unread.length === 0) return
  const byUser = new Map()
  for (const {userId, id} of unread.splice(0)) {
    if (!peers.has(userId)) continue
    if (!byUser.has(userId)) byUser.set(userId, [])
    byUser.get(userId).push(id)
  }
  for (const [userId, ids] of byUser) {
    for (let i = 0; i < ids.length; i += MAX_RCPT_IDS) {
      send({t: 'rcpt', s: 'r', ids: ids.slice(i, i + MAX_RCPT_IDS)}, userId).catch(() => {})
    }
  }
}
document.addEventListener('visibilitychange', flushReads)

function renderReceipt(m) {
  const total = m.recipients.size
  const names = map => [...map.values()].join(', ')
  let text, cls
  if (total === 0) {
    text = 'No entregado'
    cls = 'none'
  } else if (m.read.size === total) {
    text = total === 1 ? '✓✓ Leído' : '✓✓ Leído por todos'
    cls = 'read'
  } else if (m.read.size > 0) {
    text = `✓✓ Leído por ${names(m.read)}`
    cls = 'read'
  } else if (m.delivered.size > 0) {
    text = total === 1 ? '✓ Entregado' : `✓ Entregado a ${m.delivered.size} de ${total}`
    cls = 'delivered'
  } else {
    text = 'Enviando…'
    cls = 'sent'
  }
  m.statusEl.textContent = text
  m.statusEl.className = 'receipt ' + cls
  const lines = [...m.recipients.keys()].map(uid => {
    const name = m.delivered.get(uid) ?? peers.get(uid)?.name ?? 'Anónimo'
    const state = m.read.has(uid) ? 'leído' : m.delivered.has(uid) ? 'entregado' : 'pendiente'
    return `${name}: ${state}`
  })
  m.statusEl.title = lines.join('\n')
}

// ---------- Indicador de "escribiendo…" ----------

function setTyping(userId) {
  clearTimeout(typingUsers.get(userId))
  typingUsers.set(userId, setTimeout(() => clearTyping(userId), TYPING_TIMEOUT))
  renderTyping()
}

function clearTyping(userId) {
  if (!typingUsers.has(userId)) return
  clearTimeout(typingUsers.get(userId))
  typingUsers.delete(userId)
  renderTyping()
}

function renderTyping() {
  const names = [...typingUsers.keys()].map(uid => peers.get(uid)?.name ?? 'Alguien')
  let text = ''
  if (names.length === 1) text = `${names[0]} está escribiendo…`
  else if (names.length === 2) text = `${names[0]} y ${names[1]} están escribiendo…`
  else if (names.length > 2) text = 'Varias personas están escribiendo…'
  els.typing.textContent = text
}

function notifyTyping() {
  if (!action || peers.size === 0) return
  const hasText = els.input.value.trim().length > 0
  const now = Date.now()
  if (hasText && now - lastTypingSent > TYPING_SEND_EVERY) {
    lastTypingSent = now
    send({t: 'typing'}).catch(() => {})
  } else if (!hasText && lastTypingSent) {
    lastTypingSent = 0
    send({t: 'typing', stop: true}).catch(() => {})
  }
}

// ---------- Enviar ----------

els.sendForm.addEventListener('submit', async e => {
  e.preventDefault()
  const text = els.input.value.trim().slice(0, MAX_TEXT)
  if (!text) return
  const msg = {t: 'msg', id: crypto.randomUUID(), text, ts: Date.now()}
  els.input.value = ''
  autoGrow()
  lastTypingSent = 0 // al recibir el mensaje, los demás ocultan nuestro indicador
  const div = chatMsg({name: myName, text, ts: msg.ts, mine: true})
  const statusEl = document.createElement('div')
  div.append(statusEl)
  const m = {statusEl, recipients: new Set(peers.keys()), delivered: new Map(), read: new Map()}
  myMsgs.set(msg.id, m)
  renderReceipt(m)
  if (peers.size === 0) systemMsg('Todavía no hay nadie más en la sala; el mensaje no se ha entregado.')
  try {
    await send(msg)
  } catch (err) {
    systemMsg('Error al enviar: ' + err.message)
  }
})

els.input.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault()
    els.sendForm.requestSubmit()
  }
})
const autoGrow = () => {
  els.input.style.height = 'auto'
  els.input.style.height = Math.min(els.input.scrollHeight, 160) + 'px'
}
els.input.addEventListener('input', () => {
  autoGrow()
  notifyTyping()
})

els.copyLink.addEventListener('click', async () => {
  await navigator.clipboard.writeText(location.href)
  const prev = els.copyLink.textContent
  els.copyLink.textContent = '¡Copiado!'
  setTimeout(() => (els.copyLink.textContent = prev), 1500)
})

els.leave.addEventListener('click', async () => {
  await room?.leave()
  history.replaceState(null, '', location.pathname)
  location.reload()
})

// ---------- Renderizado (siempre con textContent: nunca HTML de otros) ----------

function setStatus(text) {
  els.status.textContent = text
}

function renderPeers() {
  els.peers.replaceChildren()
  for (const p of peers.values()) {
    const li = document.createElement('li')
    const name = document.createElement('span')
    name.className = 'peer-name'
    name.textContent = p.name ?? 'Conectando…'
    const fp = document.createElement('span')
    fp.className = 'fp'
    fp.textContent = p.fp
    li.append(name, fp)
    els.peers.append(li)
  }
  els.peerCount.textContent = peers.size
  setStatus(
    peers.size === 0
      ? 'Esperando a otros pares…'
      : `Conectado ${net.relayOnly ? 'a través del TURN' : 'de forma directa'} con ` +
          `${peers.size} ${peers.size === 1 ? 'par' : 'pares'}`
  )
}

function stickToBottom(fn) {
  const m = els.messages
  const atBottom = m.scrollHeight - m.scrollTop - m.clientHeight < 40
  fn()
  if (atBottom) m.scrollTop = m.scrollHeight
}

function chatMsg({name, fp, text, ts, mine}) {
  let div
  stickToBottom(() => {
    div = document.createElement('div')
    div.className = 'msg' + (mine ? ' mine' : '')
    const meta = document.createElement('div')
    meta.className = 'meta'
    const who = document.createElement('strong')
    who.textContent = mine ? 'Tú' : name
    if (fp) who.title = 'Huella: ' + fp
    const time = document.createElement('time')
    time.textContent = new Date(ts).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'})
    meta.append(who, time)
    const body = document.createElement('div')
    body.className = 'body'
    body.textContent = text
    div.append(meta, body)
    els.messages.append(div)
  })
  return div
}

function systemMsg(text) {
  stickToBottom(() => {
    const div = document.createElement('div')
    div.className = 'system'
    div.textContent = text
    els.messages.append(div)
  })
}
