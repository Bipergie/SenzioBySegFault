import { createPortal } from 'preact/compat'
import { useId, useLayoutEffect, useRef, useState } from 'preact/hooks'
import { Dialog } from '../chat/dialog.tsx'
import type { Member } from '../chat/local-chat.ts'
import { Avatar, Icon } from '../chat/visuals.tsx'
import type { CallAction, CallOutcome, CallSession, CallTarget, CallTracks, CallType } from './call-session.ts'
import { CallNetworkIndicator } from './CallNetworkIndicator.tsx'
import { MicrophoneMeter } from './MicrophoneMeter.tsx'
import { useCallMedia } from './use-call-media.ts'
import type { InputKind } from './use-call-media.ts'
import './call.css'

const outcomes: Record<CallOutcome, string> = {
  abouti: 'Appel terminé',
  refuse: 'Appel refusé',
  manque: 'Appel manqué',
  annule: 'Appel annulé',
  interrompu: 'Appel interrompu',
}

function StreamVideo({ stream, local = false }: { stream: MediaStream; local?: boolean }) {
  const ref = useRef<HTMLVideoElement>(null)
  useLayoutEffect(() => {
    const video = ref.current
    if (!video) return
    video.srcObject = stream
    return () => { video.srcObject = null }
  }, [stream])

  return <video ref={ref} autoPlay playsInline muted aria-label={local ? 'Aperçu de ta caméra' : 'Vidéo de ton interlocuteur'} />
}

function StreamAudio({ stream }: { stream: MediaStream }) {
  const ref = useRef<HTMLAudioElement>(null)
  useLayoutEffect(() => {
    const audio = ref.current
    if (!audio) return
    audio.srcObject = stream
    return () => { audio.srcObject = null }
  }, [stream])

  return <audio ref={ref} autoPlay />
}

function CallDuration({ startedAt }: { startedAt: string }) {
  const [now, setNow] = useState(Date.now)
  useLayoutEffect(() => {
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [startedAt])

  const started = Date.parse(startedAt)
  if (!Number.isFinite(started)) return null
  const elapsed = Math.max(0, Math.floor((now - started) / 1000))
  const minutes = Math.floor(elapsed / 60)
  const seconds = elapsed % 60
  const duration = [minutes, seconds].map((part) => String(part).padStart(2, '0')).join(':')
  return <time class="call-duration" dateTime={`PT${minutes}M${seconds}S`} aria-label={`Durée : ${minutes} min ${seconds} s`}>{duration}</time>
}

function DeviceField({ kind, media }: { kind: InputKind; media: ReturnType<typeof useCallMedia> }) {
  const input = media.inputs[kind]
  const title = kind === 'audio' ? 'Microphone' : 'Caméra'
  const devices = media.devices.filter((device) =>
    device.kind === (kind === 'audio' ? 'audioinput' : 'videoinput') && device.deviceId && device.deviceId !== 'default')

  return <label class="field call-device-field">
    <span>{title}</span>
    <select value={input.deviceId} disabled={!media.supported || input.pending}
      onChange={(event) => media.select(kind, event.currentTarget.value)}>
      <option value="">Périphérique par défaut</option>
      {input.deviceId && !devices.some((device) => device.deviceId === input.deviceId) &&
        <option value={input.deviceId} disabled>Périphérique indisponible</option>}
      {devices.map((device, index) => <option value={device.deviceId} key={device.deviceId}>{device.label || `${title} ${index + 1}`}</option>)}
    </select>
  </label>
}

function CallMedia({ type, participant, me, session, preview, onAction, onTracks, compactControls, onResize }: {
  type: CallType
  participant?: Member
  me: Member
  session: Exclude<CallSession, { phase: 'ended' }>
  preview: boolean
  onAction: (action: CallAction) => void
  onTracks?: (tracks: CallTracks) => void
  compactControls?: HTMLDivElement | null
  onResize?: () => void
}) {
  const media = useCallMedia()
  const [devicesOpen, setDevicesOpen] = useState(false)
  const microphoneContext = useRef<AudioContext | null>(null)
  const devicesId = useId()
  const video = type === 'video'
  const { audio, video: camera } = media.inputs
  const remote = session.phase === 'active' ? session.remoteStream : undefined
  const remoteCamera = session.phase === 'active' ? session.remoteCamera : undefined
  const showRemoteVideo = video && remoteCamera !== false && remote && remote.getVideoTracks().length > 0
  const microphoneTitle = audio.stream || audio.pending ? 'Couper le microphone' : 'Activer le microphone'
  const status = {
    preparation: participant ? 'Préparation' : 'Test des périphériques',
    incoming: 'Appel entrant',
    outgoing: 'En attente de réponse',
    connecting: 'Connexion de l’appel',
    active: 'Appel en cours',
  }[session.phase]
  const callerHint = video && remoteCamera === false && session.phase === 'active' ? 'Caméra coupée' :
    session.phase === 'incoming' ? 'Souhaite te joindre' :
    session.phase === 'outgoing' ? 'Sonnerie…' : 'Participant distant'

  function closeMicrophoneContext() {
    const context = microphoneContext.current
    microphoneContext.current = null
    void context?.close().catch(() => undefined)
  }

  useLayoutEffect(() => closeMicrophoneContext, [])
  useLayoutEffect(() => {
    onTracks?.({ audio: audio.stream?.getAudioTracks()[0] ?? null, video: camera.stream?.getVideoTracks()[0] ?? null })
  }, [onTracks, audio.stream, camera.stream])
  useLayoutEffect(() => () => onTracks?.({ audio: null, video: null }), [onTracks])
  useLayoutEffect(() => {
    if (!audio.stream && !audio.pending) closeMicrophoneContext()
  }, [audio.stream, audio.pending])

  function toggleMicrophone() {
    if (preview && !audio.stream && !audio.pending && typeof AudioContext === 'function') {
      try {
        // Démarre l’analyse pendant le clic, avant la demande asynchrone d’accès au micro.
        const context = microphoneContext.current ??= new AudioContext()
        void context.resume().catch(() => undefined)
      } catch {
        // Le microphone reste utilisable si l’analyse audio échoue.
      }
    }
    media.toggle('audio')
  }

  return <><div class="call-body">
    <div class="call-content">
      <div class="call-summary">
        <span class="call-status" role="status" data-phase={session.phase}>
          <span aria-hidden="true" />{status}
        </span>
        {session.phase === 'active' && <>
          <CallDuration startedAt={session.debut_le} />
          <CallNetworkIndicator stats={session.networkStats} />
        </>}
        {preview && <p class="call-local-notice">Le micro et la caméra sont testés sur cet appareil.</p>}
      </div>
      <div class="call-stage" data-split={video && !!participant}>
        {participant && <div class="call-tile" data-ringing={session.phase === 'incoming' || session.phase === 'outgoing'}>
          {showRemoteVideo
            ? <StreamVideo stream={remote} />
            : <div class="call-tile-content"><Avatar member={participant} size="large" /><span>{callerHint}</span></div>}
          <strong class="call-tile-label">{participant.name}</strong>
        </div>}
        {video && <div class="call-tile call-self-tile">
          {camera.stream ? <StreamVideo stream={camera.stream} local /> : <div class="call-tile-content">
            <Avatar member={me} size="large" /><span>{camera.pending ? 'Démarrage…' : 'Caméra coupée'}</span>
          </div>}
          <strong class="call-tile-label">Toi</strong>
        </div>}
      </div>
      {remote && <StreamAudio stream={remote} />}
    </div>
    <div class="call-footer">
      {!media.supported && <p class="form-error">L’accès au micro et à la caméra nécessite un navigateur compatible sur HTTPS ou localhost.</p>}
      {audio.error && <p class="form-error" role="alert">Microphone · {audio.error}</p>}
      {video && camera.error && <p class="form-error" role="alert">Caméra · {camera.error}</p>}
      <div class="call-controls" role="group" aria-label="Contrôles de l’appel">
        <button class="button call-control" type="button" aria-label="Microphone" aria-pressed={!!audio.stream}
          title={microphoneTitle}
          disabled={!media.supported} onClick={toggleMicrophone}>
          <Icon name={audio.stream ? 'mic' : 'micOff'} />
          <span>{audio.pending ? 'Connexion…' : audio.stream ? 'Micro activé' : 'Micro coupé'}</span>
        </button>
        {video && <button class="button call-control" type="button" aria-label="Caméra" aria-pressed={!!camera.stream}
          title={camera.stream || camera.pending ? 'Couper la caméra' : 'Activer la caméra'}
          disabled={!media.supported} onClick={() => media.toggle('video')}>
          <Icon name={camera.stream ? 'camera' : 'cameraOff'} />
          <span>{camera.pending ? 'Connexion…' : camera.stream ? 'Caméra activée' : 'Caméra coupée'}</span>
        </button>}
        <button class="button call-control call-devices" type="button" aria-expanded={devicesOpen} aria-controls={devicesId}
          onClick={() => setDevicesOpen(!devicesOpen)}>
          <Icon name="settings" /> Périphériques
        </button>
        {onResize && <button class="button call-control" type="button" onClick={onResize}>
          <Icon name="minimize" /><span>Réduire l’appel</span>
        </button>}
        {session.phase === 'active' && <button class="button call-control call-stop" type="button" title="Raccrocher" aria-label="Raccrocher"
          onClick={() => onAction('hangup')}><Icon name="phoneOff" /><span>Raccrocher</span></button>}
      </div>
      {preview && <MicrophoneMeter stream={audio.stream} context={microphoneContext.current} />}
      <div class="call-device-panel" id={devicesId} hidden={!devicesOpen}>
        <DeviceField kind="audio" media={media} />
        {video && <DeviceField kind="video" media={media} />}
      </div>
      {session.phase !== 'active' && <div class="call-actions">
        {!participant && <button class="button" type="button" onClick={() => onAction('close')}>Terminer le test</button>}
        {participant && session.phase === 'preparation' && <>
          <button class="button" type="button" onClick={() => onAction('close')}>Annuler</button>
          <button class="button button-primary" type="button" onClick={() => onAction('start')}>
            <Icon name="phone" /> Appeler
          </button>
        </>}
        {session.phase === 'incoming' && <>
          <button class="button call-stop" type="button" onClick={() => onAction('decline')}><Icon name="phoneOff" /> Refuser</button>
          <button class="button button-primary" type="button" onClick={() => onAction('accept')}><Icon name="phone" /> Accepter</button>
        </>}
        {(session.phase === 'outgoing' || session.phase === 'connecting') && <button class="button call-stop" type="button" onClick={() => onAction('cancel')}>
          <Icon name="phoneOff" /> Annuler l’appel
        </button>}
      </div>}
    </div>
  </div>{compactControls && onResize && createPortal(<>
    <button class="icon-button" type="button" aria-label="Agrandir l’appel" title="Agrandir l’appel" onClick={onResize}>
      <Icon name="maximize" />
    </button>
    <button class="icon-button" type="button" aria-label="Microphone" aria-pressed={!!audio.stream}
      title={microphoneTitle} disabled={!media.supported} onClick={toggleMicrophone}>
      <Icon name={audio.stream ? 'mic' : 'micOff'} />
    </button>
    <button class="icon-button call-stop" type="button" aria-label="Raccrocher" title="Raccrocher" onClick={() => onAction('hangup')}>
      <Icon name="phoneOff" />
    </button>
  </>, compactControls)}</>
}

const dismissAction: Record<Exclude<CallSession['phase'], 'active'>, CallAction> = {
  preparation: 'close',
  incoming: 'decline',
  outgoing: 'cancel',
  connecting: 'cancel',
  ended: 'close',
}

export function CallDialog({ target, me, session, onAction, onTracks, compact, compactControls, onResize }: {
  target: CallTarget
  me: Member
  session: CallSession
  onAction: (action: CallAction) => void
  onTracks: (tracks: CallTracks) => void
  compact: boolean
  onResize: () => void
  compactControls: HTMLDivElement | null
}) {
  const typeLabel = target.type === 'video' ? 'Appel vidéo' : 'Appel audio'
  const active = session.phase === 'active'
  return <Dialog title={typeLabel} className={active ? 'call-dialog call-expanded' : 'call-dialog'}
    open={!compact} showCloseButton={false} onClose={active ? onResize : () => onAction(dismissAction[session.phase])}>
    {session.phase === 'ended'
      ? <div class="call-ended">
        <Avatar member={target.participant} size="large" />
        <strong>{target.participant.name}</strong>
        <p role="status">{outcomes[session.issue]}</p>
        {session.error && <p class="form-error" role="alert">{session.error}</p>}
        <button class="button" type="button" onClick={() => onAction('close')}>Fermer le résumé</button>
      </div>
      : <CallMedia type={target.type} participant={target.participant} me={me} session={session}
        preview={false} onAction={onAction} onTracks={onTracks} compactControls={compactControls}
        onResize={active ? onResize : undefined} />}
  </Dialog>
}

export function DevicePreview({ me, onClose }: { me: Member; onClose: () => void }) {
  return <Dialog title="Tester le micro et la caméra" className="call-dialog" onClose={onClose}>
    <CallMedia type="video" me={me} session={{ phase: 'preparation' }} preview onAction={onClose} />
  </Dialog>
}
