import { useCallback, useEffect, useRef, useState } from 'react'
import { DEFAULT_QUALITY, MAX_SCREENS, captureScreen, raiseStartBitrate, tuneCall } from '../lib/media.js'
import { every } from '../lib/ticker.js'
import { cleanName, cleanPlace, cleanText, getPlace, hostId, knownPlace, openViewerPeer, safeCode } from '../lib/room.js'

const CONNECT_TIMEOUT_MS = 20000
const NOT_FOUND_RETRIES = 2 // a host that just lost its signalling link is back within a few seconds
const NOT_FOUND_DELAY_MS = 3500
const IN_ROOM = ['connecting', 'watching', 'waiting']
const CODE_REPLY_TIMEOUT_MS = 8000
const PING_MS = 5000
const SILENCE_MS = 45000 // the host answers every ping: this long without hearing anything means the link is dead
const MAX_RECOVERIES = 6 // automatic rejoin attempts after the link drops, before giving up
const RECOVERY_STEP_MS = 1500
const MEDIA_WAIT_MS = 10000 // inside the room, a screen should arrive within this; otherwise ask the host again
const MEDIA_RETRY_MS = 3000 // after a screen's link fails, wait a moment for a new call before asking
const SLOW_MEDIA_TRIES = 2 // after this many requests, explain the wait on that screen
const CALL_GRACE_MS = 10000 // a screen's call that is still connecting gets this long before it is asked for again
const MAX_ID_LENGTH = 64
const MAX_CHAT_LENGTH = 500
const MAX_CHAT_HISTORY = 100

/** Chat lines come from the host's browser, so rebuild every field instead of trusting the shape. */
function cleanChat(m) {
  return { id: Number(m?.id) || 0, fromId: String(m?.fromId ?? ''), from: cleanName(m?.from), text: cleanText(m?.text, MAX_CHAT_LENGTH), ts: Number(m?.ts) || 0 }
}

const cleanId = (value) => String(value ?? '').slice(0, MAX_ID_LENGTH)

/**
 * status: idle | connecting | password | watching | waiting | ended | kicked | error
 * `screens` lists what is shown in the room, up to MAX_SCREENS at once: { id, name, audio, stream, mine, slow }.
 * `stream` is null while that screen is still on its way; `mine` marks my own screen (a local preview).
 */
export function useViewer() {
  const [status, setStatus] = useState('idle')
  const [screens, setScreens] = useState([])
  const [error, setError] = useState('')
  const [code, setCode] = useState('')
  const [roster, setRoster] = useState({ host: '', hostPlace: '', list: [] })
  const [meId, setMeId] = useState('')
  const [presenting, setPresenting] = useState(false)
  const [shareError, setShareError] = useState('')
  const [messages, setMessages] = useState([])
  const peerRef = useRef(null)
  const connRef = useRef(null)
  const timerRef = useRef(null)
  const shareRef = useRef(null)
  const codeReply = useRef(null)
  const lastHeard = useRef(0)
  const creds = useRef({ name: '', password: '' })
  const heard = useRef(false) // the host has answered something on the current attempt
  const roomRef = useRef('')
  const joinRef = useRef(null)
  const statusRef = useRef('idle')
  const notFound = useRef(0)
  const recoveries = useRef(0) // automatic rejoin attempts since the link last worked
  const retryTimer = useRef(null)
  // Screens, as the host last described them, and what has reached me for each.
  const listRef = useRef([]) // [{ id, name, audio }]
  const calls = useRef(new Map()) // screen id -> incoming call
  const remotes = useRef(new Map()) // screen id -> stream
  const waits = useRef(new Map()) // screen id -> { timer, tries }: screens I am still waiting for
  const slow = useRef(new Set()) // screens that keep not arriving
  statusRef.current = status

  /** Inside the room: the host has answered, even if no screen has arrived yet ('connecting'). */
  const inRoom = () =>
    statusRef.current === 'watching' || statusRef.current === 'waiting' || (statusRef.current === 'connecting' && heard.current)

  /** Rebuilds `screens` from what the host described and what has arrived, and the status that follows from it. */
  const render = useCallback(() => {
    const me = peerRef.current?.id
    const local = shareRef.current?.media ?? null
    const list = listRef.current
    const out = list.map((x) =>
      x.id === me
        ? { ...x, mine: true, stream: local, slow: false }
        : { ...x, mine: false, stream: remotes.current.get(x.id) ?? null, slow: slow.current.has(x.id) },
    )
    // My screen shows at once, before the host has it and lists it.
    if (local && !list.some((x) => x.id === me)) out.push({ id: me, name: creds.current.name, audio: false, mine: true, stream: local, slow: false })
    const shown = out.filter((x) => !x.mine || x.stream)
    setScreens(shown)
    setPresenting(Boolean(local))
    if (!heard.current || !connRef.current) return
    const next = shown.length === 0 ? 'waiting' : shown.some((x) => x.stream) ? 'watching' : 'connecting'
    setStatus((s) => (IN_ROOM.includes(s) ? next : s))
  }, [])

  /** Stops waiting for one screen: it arrived, it ended or I left. */
  const settleScreen = useCallback((id) => {
    clearTimeout(waits.current.get(id)?.timer)
    waits.current.delete(id)
    slow.current.delete(id)
  }, [])

  /**
   * Waits for one screen and keeps asking the host for it until it comes. The host can fail to place the call
   * (its signalling link was reconnecting) or the call itself can fail; without this the tile would sit on
   * "Conectando" forever.
   */
  const awaitScreen = useCallback(
    (id, delay = MEDIA_WAIT_MS) => {
      const old = waits.current.get(id)
      clearTimeout(old?.timer)
      const wait = { timer: 0, tries: old?.tries ?? 0 }
      waits.current.set(id, wait)
      const check = () => {
        if (waits.current.get(id) !== wait) return
        const conn = connRef.current
        // A call for this screen is still connecting: give it time instead of replacing it with a new one.
        const pending = calls.current.get(id)
        if (pending && Date.now() - pending.startedAt < CALL_GRACE_MS) {
          wait.timer = setTimeout(check, CALL_GRACE_MS - (Date.now() - pending.startedAt))
          return
        }
        if (conn?.open) {
          wait.tries++
          if (wait.tries >= SLOW_MEDIA_TRIES && !slow.current.has(id)) {
            slow.current.add(id)
            render()
          }
          conn.send({ type: 'resend', screen: id })
        }
        wait.timer = setTimeout(check, MEDIA_WAIT_MS)
      }
      wait.timer = setTimeout(check, delay)
    },
    [render],
  )

  /** Forgets one screen entirely: its call, its stream and the wait for it. */
  const dropScreen = useCallback(
    (id) => {
      const call = calls.current.get(id)
      calls.current.delete(id) // first, so the close below is not taken for a failed link
      call?.close()
      remotes.current.delete(id)
      settleScreen(id)
    },
    [settleScreen],
  )

  /** Forgets every screen: the link to the host is gone or being replaced. */
  const dropScreens = useCallback(() => {
    for (const id of new Set([...calls.current.keys(), ...remotes.current.keys(), ...waits.current.keys()])) dropScreen(id)
    listRef.current = []
  }, [dropScreen])

  /** Stops presenting my own screen; `notify` tells the host so it can stop relaying. */
  const stopShare = useCallback((notify = true) => {
    const current = shareRef.current
    if (!current) return
    shareRef.current = null
    current.media.getTracks().forEach((track) => track.stop())
    current.call.close()
    if (notify) connRef.current?.send({ type: 'share-stop' })
  }, [])

  /** Leaves for good. The host is told first so the roster updates at once; `immediate` is for a closing tab. */
  const teardown = useCallback(
    (immediate = false) => {
      stopShare(false)
      clearTimeout(timerRef.current)
      clearTimeout(retryTimer.current)
      dropScreens()
      recoveries.current = 0
      const conn = connRef.current
      const peer = peerRef.current
      if (conn?.open) conn.send({ type: 'bye' })
      connRef.current = null
      peerRef.current = null
      if (immediate) peer?.destroy()
      else setTimeout(() => peer?.destroy(), 300) // lets the goodbye leave before the connection drops
      setScreens([])
      setPresenting(false)
      setMessages([])
    },
    [dropScreens, stopShare],
  )

  const leave = useCallback(() => {
    teardown()
    setError('')
    setShareError('')
    setCode('')
    setRoster({ host: '', hostPlace: '', list: [] })
    setStatus('idle')
  }, [teardown])

  const fail = useCallback(
    (message) => {
      clearTimeout(timerRef.current)
      clearTimeout(retryTimer.current)
      dropScreens()
      setScreens([])
      recoveries.current = 0
      setError(message)
      setStatus('error')
    },
    [dropScreens],
  )

  /**
   * The link to the host dropped without the host saying it closed the room (network blip, sleeping laptop,
   * a throttled tab). Rejoin on our own a few times; only a host that stays gone ends the room for us.
   */
  const lose = useCallback(() => {
    if (!inRoom()) return
    if (recoveries.current >= MAX_RECOVERIES) {
      recoveries.current = 0
      setStatus('ended')
      return
    }
    const attempt = ++recoveries.current
    stopShare(false)
    dropScreens()
    setScreens([])
    setPresenting(false)
    clearTimeout(timerRef.current)
    clearTimeout(retryTimer.current)
    statusRef.current = 'connecting'
    setStatus('connecting')
    retryTimer.current = setTimeout(
      () => joinRef.current(roomRef.current, creds.current.name, creds.current.password),
      Math.min(RECOVERY_STEP_MS * attempt, 6000),
    )
  }, [dropScreens, stopShare])

  const connect = useCallback(
    (roomCode) => {
      const peer = peerRef.current
      setCode(roomCode)
      connRef.current?.close()
      const conn = peer.connect(hostId(roomCode), { reliable: true })
      connRef.current = conn
      roomRef.current = roomCode
      heard.current = false
      dropScreens() // a new link: the host's first 'sharing' message says what to wait for

      conn.on('open', () => {
        lastHeard.current = Date.now()
        const place = knownPlace()
        conn.send({ type: 'join', name: creds.current.name, password: creds.current.password, place })
        // The lookup may still be running: tell the host the city as soon as it is known.
        if (!place)
          getPlace().then((found) => {
            if (found && connRef.current === conn) conn.send({ type: 'place', place: found })
          })
      })
      conn.on('data', (msg) => {
        lastHeard.current = Date.now()
        heard.current = true
        switch (msg?.type) {
          case 'denied':
            clearTimeout(timerRef.current)
            if (msg.reason === 'name') {
              fail('Informe seu nome para entrar na sala.')
            } else if (msg.reason === 'full') {
              fail('A sala está cheia no momento.')
            } else if (msg.reason === 'rate') {
              fail('Muitas tentativas de senha nesta sala. Espere um minuto e tente de novo.')
            } else {
              setError(msg.reason === 'wrong' ? 'Senha incorreta. Tente de novo.' : '')
              setStatus('password')
            }
            break
          case 'roster':
            recoveries.current = 0
            // The host is trusted to run the room, not to send well-formed data: rebuild every field.
            setRoster({
              host: cleanName(msg.host),
              hostPlace: cleanPlace(msg.hostPlace),
              list: (Array.isArray(msg.list) ? msg.list : []).slice(0, 100).map((p) => ({
                id: String(p?.id ?? ''),
                name: cleanName(p?.name),
                place: cleanPlace(p?.place),
                mod: p?.mod === true,
                share: p?.share === true,
              })),
            })
            break
          case 'sharing': {
            clearTimeout(timerRef.current)
            const me = peerRef.current?.id
            const list = (Array.isArray(msg.list) ? msg.list : [])
              .slice(0, MAX_SCREENS)
              .map((x) => ({ id: cleanId(x?.id), name: cleanName(x?.name), audio: x?.audio === true }))
              .filter((x) => x.id)
            listRef.current = list
            const live = new Set(list.map((x) => x.id))
            for (const id of new Set([...calls.current.keys(), ...remotes.current.keys(), ...waits.current.keys()]))
              if (!live.has(id)) dropScreen(id)
            // Every screen that is not mine and has not reached me yet is on its way: watch for it.
            for (const x of list) if (x.id !== me && !remotes.current.has(x.id) && !waits.current.has(x.id)) awaitScreen(x.id)
            render()
            break
          }
          case 'stop-share':
            stopShare(false)
            render()
            break
          case 'share-denied':
            stopShare(false)
            render()
            setShareError(
              msg.reason === 'full' || msg.reason === 'busy'
                ? `A sala já tem ${MAX_SCREENS} telas ao vivo. Espere alguém parar.`
                : msg.reason === 'failed'
                  ? 'Sua tela não chegou ao anfitrião. Tente espelhar de novo.'
                  : 'Você não tem permissão para espelhar nesta sala.',
            )
            break
          case 'chat': {
            const line = cleanChat(msg.msg)
            if (line.text) setMessages((all) => (all.some((m) => m.id === line.id) ? all : [...all, line].slice(-MAX_CHAT_HISTORY)))
            break
          }
          case 'chat-history':
            setMessages(
              (Array.isArray(msg.list) ? msg.list : [])
                .slice(-MAX_CHAT_HISTORY)
                .map(cleanChat)
                .filter((m) => m.text),
            )
            break
          case 'closed':
            // The host closed the room (or its tab): no need to wait for the connection to time out.
            if (connRef.current === conn) {
              connRef.current = null // on purpose: the close that follows is not a dropped link
              stopShare(false)
              dropScreens()
              clearTimeout(timerRef.current)
              setStatus((s) => (IN_ROOM.includes(s) ? 'ended' : s))
            }
            break
          case 'recode': {
            const next = safeCode(msg.code)
            if (!next) break
            stopShare(false)
            codeReply.current?.({ code: next })
            connect(next)
            render()
            break
          }
          case 'code-error':
            codeReply.current?.({ error: cleanText(msg.error, 120) })
            break
          case 'kicked':
            teardown(true)
            setStatus('kicked')
            break
        }
      })
      conn.on('close', () => {
        if (connRef.current === conn) lose()
      })

      // Before the host has answered anything, a failed attempt ends the join with an error.
      const giveUp = (message) => {
        if (connRef.current !== conn || heard.current) return
        fail(message)
      }
      const TIMEOUT_MESSAGE =
        'A conexão demorou demais. Sua rede, a do anfitrião ou uma VPN bloqueia a conexão. Tente desligar a VPN, usar outro Wi-Fi ou dados móveis.'
      conn.on('error', () => giveUp(TIMEOUT_MESSAGE))
      conn.on('close', () => giveUp(TIMEOUT_MESSAGE))
      // A network that drops direct UDP makes ICE fail well before the timeout: report it at once.
      const pc = conn.peerConnection
      pc?.addEventListener('iceconnectionstatechange', () => {
        if (pc.iceConnectionState === 'failed') giveUp(TIMEOUT_MESSAGE)
      })

      clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => giveUp(TIMEOUT_MESSAGE), CONNECT_TIMEOUT_MS)
    },
    [awaitScreen, dropScreen, dropScreens, fail, lose, render, stopShare, teardown],
  )

  const join = useCallback(
    async (roomCode, name, password = '') => {
      creds.current = { name, password }
      notFound.current = 0
      setError('')
      setStatus('connecting')

      let peer = peerRef.current
      if (!peer || peer.destroyed || peer.disconnected) {
        peer?.destroy()
        try {
          peer = await openViewerPeer()
        } catch {
          fail('Não foi possível conectar ao serviço de salas. Verifique sua internet e tente de novo.')
          return
        }
        peerRef.current = peer
        setMeId(peer.id)

        // Only the room's host may send video here. Peer ids of other viewers are visible in the roster,
        // so any call from someone else is dropped instead of being played.
        peer.on('connection', (stray) => stray.close())
        peer.on('call', (call) => {
          if (call.peer !== connRef.current?.peer) {
            call.close()
            return
          }
          // Each screen comes in its own call, labelled by the host. A host without labels sends only its own.
          const screen = cleanId(call.metadata?.screen) || 'host'
          if (screen === peer.id) {
            call.close()
            return
          }
          // After a failed try, answer with the browser's own SDP: some browsers refuse the edited one.
          const retrying = (waits.current.get(screen)?.tries ?? 0) > 0
          call.answer(undefined, retrying ? {} : { sdpTransform: raiseStartBitrate })
          const previous = calls.current.get(screen)
          calls.current.set(screen, call)
          previous?.close() // the old picture stays up until the new one arrives
          if (!waits.current.has(screen)) awaitScreen(screen) // and if the new one never connects, ask again
          call.startedAt = Date.now()
          // The track shows up before the link works, and a link can stall without ever failing (the network
          // part connects but the encryption handshake never finishes). The screen only counts as arrived once
          // the whole connection is up; until then the wait keeps watching it and asks again if it stalls.
          const pc = call.peerConnection
          const up = () => {
            const state = pc?.connectionState ?? pc?.iceConnectionState // older browsers only report ICE
            return state === 'connected' || state === 'completed'
          }
          const show = () => {
            if (calls.current.get(screen) !== call || !call.remote || !up()) return
            clearTimeout(timerRef.current)
            settleScreen(screen)
            remotes.current.set(screen, call.remote)
            render()
          }
          call.on('stream', (remote) => {
            call.remote = remote
            show()
          })
          call.on('iceStateChanged', show)
          pc?.addEventListener('connectionstatechange', () => {
            if (pc.connectionState === 'failed') call.close() // PeerJS only closes on an ICE failure
            else show()
          })
          // This screen's link failed (ICE gave up, the host's network changed): get a new one.
          const lost = () => {
            if (calls.current.get(screen) !== call) return
            calls.current.delete(screen)
            remotes.current.delete(screen)
            if (listRef.current.some((x) => x.id === screen)) awaitScreen(screen, MEDIA_RETRY_MS)
            render()
          }
          call.on('close', lost)
          call.on('error', lost)
        })

        peer.on('error', (err) => {
          if (peerRef.current !== peer) return
          if (err.type === 'peer-unavailable') {
            // The host may be re-registering after a network blip: look again before giving up.
            if (statusRef.current === 'connecting' && notFound.current < NOT_FOUND_RETRIES) {
              notFound.current++
              setTimeout(() => {
                if (peerRef.current === peer && statusRef.current === 'connecting') connect(roomRef.current)
              }, NOT_FOUND_DELAY_MS)
              return
            }
            if (recoveries.current > 0) {
              // We were inside this room a moment ago and it no longer exists: it simply ended.
              recoveries.current = 0
              clearTimeout(timerRef.current)
              setStatus('ended')
              return
            }
            fail('Não encontramos uma sala com esse código. Confira com quem está espelhando.')
            return
          }
          // Once inside, a signalling hiccup must not throw the person out: the room link is already direct.
          if (statusRef.current === 'connecting' || statusRef.current === 'idle') {
            fail('A conexão falhou. Verifique sua internet e tente de novo.')
          }
        })
      }

      connect(roomCode)
    },
    [awaitScreen, connect, fail, render, settleScreen],
  )
  joinRef.current = join

  /** Presents my screen alongside the others. Only works if the host granted permission and a place is free. */
  const startShare = useCallback(async () => {
    setShareError('')
    const peer = peerRef.current
    const conn = connRef.current
    if (!peer || !conn || shareRef.current) return
    const others = () => listRef.current.filter((x) => x.id !== peer.id).length
    const FULL = `A sala já tem ${MAX_SCREENS} telas ao vivo. Espere alguém parar.`
    if (others() >= MAX_SCREENS) {
      setShareError(FULL)
      return
    }

    let media
    try {
      media = await captureScreen(DEFAULT_QUALITY)
    } catch (err) {
      if (err.name !== 'NotAllowedError') setShareError(`Não foi possível capturar a tela neste navegador. (${err.name})`)
      return
    }
    // The room may have filled up, or the link changed, while the screen picker was open.
    if (connRef.current !== conn || peerRef.current !== peer || others() >= MAX_SCREENS) {
      media.getTracks().forEach((track) => track.stop())
      if (connRef.current === conn) setShareError(FULL)
      return
    }

    const call = peer.call(conn.peer, media, { metadata: { screen: peer.id } })
    if (!call) {
      media.getTracks().forEach((track) => track.stop())
      setShareError('Não foi possível enviar sua tela agora. Tente de novo em instantes.')
      return
    }
    tuneCall(call, DEFAULT_QUALITY)
    shareRef.current = { media, call }
    media.getVideoTracks()[0].addEventListener('ended', () => {
      if (shareRef.current?.media === media) {
        stopShare(true)
        render()
      }
    })
    render()
  }, [render, stopShare])

  const endShare = useCallback(() => {
    stopShare(true)
    render()
  }, [render, stopShare])

  // Admin commands: the host checks the permission again before doing any of them.
  const kick = useCallback((target) => connRef.current?.send({ type: 'kick', target }), [])
  const setAdmin = useCallback((target, value) => connRef.current?.send({ type: 'set-admin', target, value }), [])
  const setSharer = useCallback((target, value) => connRef.current?.send({ type: 'set-sharer', target, value }), [])
  const stopGuest = useCallback((target) => connRef.current?.send({ type: 'stop-guest', target }), [])
  const changeCode = useCallback(
    (desired) =>
      new Promise((resolve) => {
        const timer = setTimeout(() => finish({ error: 'O anfitrião não respondeu. Tente de novo.' }), CODE_REPLY_TIMEOUT_MS)
        function finish(result) {
          clearTimeout(timer)
          codeReply.current = null
          resolve(result)
        }
        codeReply.current = finish
        connRef.current?.send({ type: 'change-code', code: desired })
      }),
    [],
  )

  useEffect(() => leave, [leave])

  // Keeps the host's roster honest and notices a link that died. The ticker keeps running in a background tab,
  // and coming back to the tab (or the network returning) checks the link at once.
  useEffect(() => {
    const check = () => {
      const conn = connRef.current
      if (!conn) return
      if (conn.open) conn.send({ type: 'ping' })
      const live = inRoom()
      if (live && (!conn.open || Date.now() - lastHeard.current > SILENCE_MS)) {
        connRef.current = null
        conn.close()
        lose()
      }
    }
    const stop = every(PING_MS, check)
    const wake = () => {
      if (document.visibilityState !== 'hidden') check()
    }
    document.addEventListener('visibilitychange', wake)
    window.addEventListener('online', wake)
    return () => {
      stop()
      document.removeEventListener('visibilitychange', wake)
      window.removeEventListener('online', wake)
    }
  }, [lose])

  // Closing the tab must take me out of the room right away, not after a timeout.
  useEffect(() => {
    const leaving = () => teardown(true)
    window.addEventListener('pagehide', leaving)
    return () => window.removeEventListener('pagehide', leaving)
  }, [teardown])

  const sendChat = useCallback((text) => {
    const clean = cleanText(text, MAX_CHAT_LENGTH)
    if (clean) connRef.current?.send({ type: 'chat', text: clean })
  }, [])

  return {
    status,
    screens,
    error,
    code,
    roster,
    meId,
    presenting,
    shareError,
    messages,
    sendChat,
    join,
    leave,
    kick,
    setAdmin,
    setSharer,
    stopGuest,
    changeCode,
    startShare,
    stopShare: endShare,
  }
}
