import { useEffect, useRef, useState } from 'react'
import Icon from './Icon.jsx'
import Stage from './Stage.jsx'

/** A playing MediaStream. If the browser refuses to play it with sound, `onBlocked` fires. */
function Video({ stream, muted, volume, onBlocked }) {
  const video = useRef(null)
  const blocked = useRef(onBlocked)
  blocked.current = onBlocked
  const [size, setSize] = useState('')

  useEffect(() => {
    const el = video.current
    if (!el) return
    if (el.srcObject !== stream) el.srcObject = stream
    el.muted = muted
    el.volume = volume
    el.play?.().catch(() => {
      if (!el.muted) blocked.current?.()
    })
  }, [stream, muted, volume])

  useEffect(() => {
    const el = video.current
    const read = () => setSize(el.videoWidth ? `${el.videoWidth}×${el.videoHeight}` : '')
    el.addEventListener('loadedmetadata', read)
    el.addEventListener('resize', read)
    read()
    return () => {
      el.removeEventListener('loadedmetadata', read)
      el.removeEventListener('resize', read)
    }
  }, [stream])

  return (
    <>
      <video ref={video} autoPlay playsInline muted={muted} />
      {size && <span className="stage-size">{size}</span>}
    </>
  )
}

/**
 * The screens shown in a room, from one to MAX_SCREENS. One screen fills the stage; several sit in a grid,
 * or one is featured with the others as thumbnails. Only one screen plays sound at a time, so two
 * soundtracks never mix.
 *
 * screens: [{ id, name, audio, stream, mine, slow }]
 * `cover(screen)` may return something to show instead of a screen's video (the host's mirror warning).
 * `canStop(screen)` / `onStop(id)` add a stop button to the screens the current person may end.
 * `extra` fills the empty fourth place of a three-screen grid. `startMuted` starts with the sound off.
 */
export default function Screens({ screens, placeholder, cover, canStop, onStop, extra, startMuted = false }) {
  const [layout, setLayout] = useState('grid')
  const [focusId, setFocusId] = useState('')
  const [heardId, setHeardId] = useState('')
  const [muted, setMuted] = useState(startMuted)
  const [volume, setVolume] = useState(1)

  if (screens.length === 0) return <Stage stream={null} placeholder={placeholder} />

  // The sound comes from the chosen screen, or else from the first one that has sound. Never from my own.
  const audible = (s) => s.audio && !s.mine && s.stream
  const heard = screens.find((s) => s.id === heardId && audible(s)) ?? screens.find(audible)
  const many = screens.length > 1
  const focus = layout === 'focus' && many ? (screens.find((s) => s.id === focusId) ?? screens[0]) : null

  const tile = (s, small = false) => {
    const isHeard = heard?.id === s.id
    const covered = cover?.(s)
    return (
      <div
        key={s.id}
        className={`tile${isHeard && many ? ' tile-heard' : ''}${small ? ' tile-small' : ''}`}
        onClick={small ? () => setFocusId(s.id) : undefined}
        role={small ? 'button' : undefined}
        tabIndex={small ? 0 : undefined}
        aria-label={small ? `Destacar a tela de ${s.mine ? 'você' : s.name}` : undefined}
        onKeyDown={small ? (e) => (e.key === 'Enter' || e.key === ' ') && setFocusId(s.id) : undefined}
      >
        {covered ? (
          <div className="stage-empty">{covered}</div>
        ) : s.stream ? (
          <Video stream={s.stream} muted={!isHeard || muted} volume={volume} onBlocked={() => setMuted(true)} />
        ) : (
          <div className="stage-empty">
            <span className="spinner" aria-hidden="true" />
            {!small && (
              <span role="status">
                {s.slow
                  ? 'Esta tela está demorando para chegar. Tentando de novo… Se continuar assim, uma VPN ou a rede (sua ou de quem espelha) pode estar bloqueando o vídeo.'
                  : 'Conectando…'}
              </span>
            )}
          </div>
        )}

        <div className="tile-label">
          <span className="avatar avatar-sm" aria-hidden="true">
            {(s.name || 'A').charAt(0)}
          </span>
          {s.mine ? 'Sua tela' : s.name}
          {!small && s.audio && !s.mine && <Icon name={isHeard && !muted ? 'volume' : 'mute'} size={14} />}
        </div>

        {!small && (
          <div className="tile-actions">
            {audible(s) && !isHeard && (
              <button
                className="icon-btn tile-btn"
                type="button"
                title="Ouvir esta tela"
                aria-label={`Ouvir a tela de ${s.name}`}
                onClick={() => {
                  setHeardId(s.id)
                  setMuted(false)
                }}
              >
                <Icon name="volume" />
              </button>
            )}
            {many && layout === 'grid' && (
              <button
                className="icon-btn tile-btn"
                type="button"
                title="Destacar"
                aria-label={`Destacar a tela de ${s.mine ? 'você' : s.name}`}
                onClick={() => {
                  setFocusId(s.id)
                  setLayout('focus')
                }}
              >
                <Icon name="expand" />
              </button>
            )}
            {canStop?.(s) && (
              <button
                className="icon-btn tile-btn icon-btn-danger"
                type="button"
                title="Parar esta tela"
                aria-label={`Parar a tela de ${s.name}`}
                onClick={() => onStop(s.id)}
              >
                <Icon name="close" />
              </button>
            )}
          </div>
        )}

        {!small && isHeard && s.stream && !covered && (
          <div className="stage-controls tile-sound">
            <button
              className="icon-btn"
              type="button"
              onClick={() => setMuted(!muted)}
              aria-label={muted ? 'Ativar som' : 'Silenciar'}
              title={muted ? 'Ativar som' : 'Silenciar'}
            >
              <Icon name={muted ? 'mute' : 'volume'} />
            </button>
            <input
              className="volume"
              type="range"
              min="0"
              max="1"
              step="0.05"
              value={muted ? 0 : volume}
              aria-label="Volume"
              onChange={(e) => {
                const next = Number(e.target.value)
                setVolume(next)
                setMuted(next === 0)
              }}
            />
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="screens-wrap">
      {many && (
        <div className="screens-bar">
          <span className="field-label">{layout === 'grid' ? 'Lado a lado' : 'Destaque'}</span>
          <div className="quality-options" role="group" aria-label="Como mostrar as telas">
            <button type="button" aria-pressed={layout === 'grid'} onClick={() => setLayout('grid')}>
              Grade
            </button>
            <button
              type="button"
              aria-pressed={layout === 'focus'}
              onClick={() => {
                setFocusId(focus?.id ?? screens[0].id)
                setLayout('focus')
              }}
            >
              Destaque
            </button>
          </div>
        </div>
      )}

      {focus ? (
        <div className="screens-focus">
          {tile(focus)}
          <div className="thumbs">{screens.filter((s) => s !== focus).map((s) => tile(s, true))}</div>
        </div>
      ) : (
        <div className={`screens${many ? ' screens-many' : ''}`}>
          {screens.map((s) => tile(s))}
          {screens.length === 3 && extra && <div className="tile tile-free">{extra}</div>}
        </div>
      )}

      {many && screens.some((s) => s.audio && !s.mine) && (
        <p className="side-note">
          {layout === 'focus' ? 'Clique numa miniatura para trazê-la para o destaque. ' : ''}O som vem de uma tela por vez:
          use o alto-falante de outra tela para trocar.
        </p>
      )}
    </div>
  )
}
