import { useRef, useState } from 'preact/hooks'
import { AccountSettings } from './account-settings.tsx'
import { describeError } from './chat-api.ts'
import type { ChatApi } from './chat-api.ts'
import { DevicePreview } from '../calls/CallDialog.tsx'
import { accents } from './local-chat.ts'
import type { Identity, Member, Preferences, PresenceVisibility, TextSize } from './local-chat.ts'
import { Avatar, Icon } from './visuals.tsx'
import type { IconName } from './visuals.tsx'

type SettingsTab = 'profile' | 'appearance' | 'account' | 'privacy' | 'files' | 'calls' | 'admin'

const tabs: { key: SettingsTab; title: string; icon: IconName }[] = [
  { key: 'profile', title: 'Mon profil', icon: 'user' },
  { key: 'appearance', title: 'Apparence', icon: 'palette' },
  { key: 'account', title: 'Compte et sécurité', icon: 'lock' },
  { key: 'privacy', title: 'Confidentialité', icon: 'shield' },
  { key: 'files', title: 'Fichiers', icon: 'file' },
  { key: 'calls', title: 'Appels', icon: 'phone' },
  { key: 'admin', title: 'Administration', icon: 'shield' },
]

const AVATAR_ACCEPT = 'image/jpeg,image/png,image/gif,image/webp'
const AVATAR_MAX_BYTES = 5 * 1024 * 1024
const avatarFormats = 'JPEG, PNG, GIF et WebP. Taille maximale de 5 Mio par image.'

export function Settings({ identity, preferences, me, avatarId, presenceVisibility, displayName, updateAvatar, updatePresence, updateDisplayName,
  enabled, adminApi, supervisionEnabled, onChange, onBack, onLogout }: {
  identity: Identity
  preferences: Preferences
  me: Member
  avatarId?: string | null
  presenceVisibility?: PresenceVisibility
  displayName?: string | null
  updateAvatar: (file: File | null) => Promise<void>
  updateDisplayName: (name: string | null) => Promise<void>
  updatePresence: (visibility: PresenceVisibility) => Promise<void>
  enabled: boolean
  adminApi?: ChatApi
  supervisionEnabled?: boolean
  onChange: (patch: Partial<Preferences>) => void
  onBack: () => void
  onLogout: () => void
}) {
  const [selectedTab, setTab] = useState<SettingsTab>('profile')
  const tab = selectedTab === 'admin' && !adminApi ? 'account' : selectedTab
  const [feedback, setFeedback] = useState('')
  const [nameDraft, setNameDraft] = useState<string>()
  const [testingDevices, setTestingDevices] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const fileInput = useRef<HTMLInputElement>(null)

  async function save(change: () => Promise<void>, confirmation: string) {
    if (saving || !enabled) return
    setSaving(true)
    setFeedback('')
    setSaveError('')
    try {
      await change()
      setFeedback(confirmation)
    } catch (error) {
      setSaveError(describeError(error))
    } finally {
      setSaving(false)
    }
  }

  function chooseAvatar(file: File) {
    if (file.size > AVATAR_MAX_BYTES) {
      setFeedback('')
      setSaveError('La photo dépasse 5 Mio.')
      return
    }
    void save(() => updateAvatar(file), 'Photo de profil enregistrée.')
  }

  function switchTab(next: SettingsTab) {
    setFeedback('')
    setSaveError('')
    setTab(next)
  }

  return <main class="panel settings" aria-label="Paramètres">
    <aside class="settings-nav">
      <button type="button" class="button back-button" onClick={onBack}><Icon name="arrowLeft" /> Messagerie</button>
      <h2>Paramètres</h2>
      <nav aria-label="Sections des paramètres">
        {tabs.filter((item) => item.key !== 'admin' || adminApi).map((item) => <button key={item.key} type="button" aria-pressed={tab === item.key}
          class="settings-tab" onClick={() => switchTab(item.key)}><Icon name={item.icon} />{item.title}</button>)}
      </nav>
    </aside>
    <section class="settings-main">
      {tab === 'profile' && <div class="settings-section">
        <h1>Mon profil</h1>
        <div class="profile-preview">
          <div class="profile-banner" />
          <div class="profile-preview-body">
            <Avatar member={me} size="large" presence={presenceVisibility !== 'hidden'} />
            <div class="min-width"><strong>{me.name}</strong><span>{identity.email}</span></div>
          </div>
        </div>
        <form class="settings-box" onSubmit={(event) => {
          event.preventDefault()
          void save(async () => {
            await updateDisplayName(nameDraft?.trim() || null)
            setNameDraft(undefined)
          }, 'Nom affiché enregistré.')
        }}>
          <label class="field">Nom affiché
            <input type="text" maxLength={80} value={nameDraft ?? displayName ?? ''} placeholder={identity.name}
              disabled={!enabled || saving} onInput={(event) => setNameDraft(event.currentTarget.value)} />
          </label>
          <p>Laisse ce champ vide pour utiliser ton nom ISEN.</p>
          <div class="button-row">
            <button type="submit" class="button" disabled={!enabled || saving ||
              (nameDraft ?? displayName ?? '').trim() === (displayName ?? '')}>Enregistrer le nom</button>
          </div>
        </form>
        <div class="settings-box">
          <p id="avatar-formats">{avatarFormats}</p>
          <div class="button-row">
            <input type="file" accept={AVATAR_ACCEPT} hidden ref={fileInput} onChange={(event) => {
              const file = event.currentTarget.files?.[0]
              event.currentTarget.value = ''
              if (file) chooseAvatar(file)
            }} />
            <button type="button" class="button" aria-describedby="avatar-formats" disabled={!enabled || saving}
              onClick={() => fileInput.current?.click()}>{avatarId ? 'Remplacer la photo' : 'Choisir une photo'}</button>
            {avatarId && <button type="button" class="button button-danger" disabled={!enabled || saving}
              onClick={() => { void save(() => updateAvatar(null), 'Photo de profil retirée.') }}>Retirer la photo</button>}
          </div>
        </div>
        {saveError && <p class="form-error" role="alert">{saveError}</p>}
        <p class="settings-feedback" role="status">{saving ? 'Enregistrement…' : feedback}</p>
      </div>}

      {tab === 'appearance' && <div class="settings-section">
        <h1>Apparence</h1>
        <p class="settings-subtitle">Choisis le style de ta messagerie.</p>
        <div class="settings-box settings-row">
          <strong>Thème</strong>
          <button type="button" class="button" aria-pressed={preferences.theme === 'light'}
            onClick={() => onChange({ theme: preferences.theme === 'dark' ? 'light' : 'dark' })}>
            <Icon name={preferences.theme === 'dark' ? 'sun' : 'moon'} />
            {preferences.theme === 'dark' ? 'Activer le mode clair' : 'Activer le mode sombre'}
          </button>
        </div>
        <fieldset class="settings-box">
          <legend>Couleur d’accent</legend>
          <div class="accent-options">
            {accents.map((accent) => <label class="accent-option" key={accent.value}>
              <input type="radio" name="accent" value={accent.value} checked={preferences.accent === accent.value}
                onChange={() => { onChange({ accent: accent.value }); setFeedback('Couleur enregistrée.') }} />
              <span class={`swatch swatch-${accent.value}`}><Icon name="check" /></span>
              {accent.label}
            </label>)}
          </div>
        </fieldset>
        <div class="settings-box">
          <label class="field">Taille du texte
            <select value={preferences.textSize} onChange={(event) => {
              onChange({ textSize: event.currentTarget.value as TextSize })
              setFeedback('Taille enregistrée.')
            }}>
              <option value="small">Petite</option><option value="medium">Standard</option><option value="large">Grande</option>
            </select>
          </label>
          <div class="appearance-preview"><span class="bubble">Bonjour ! Un aperçu de tes messages.</span></div>
        </div>
        <p class="settings-feedback" role="status">{feedback}</p>
      </div>}

      {tab === 'admin' && adminApi && <AccountSettings api={adminApi} myId={me.id} supervisionEnabled={supervisionEnabled} />}

      {tab === 'account' && <div class="settings-section">
        <h1>Compte et sécurité</h1>
        <p class="settings-subtitle">{identity.email}</p>
        <div class="settings-box">
          <h2><Icon name="monitor" /> Sessions</h2>
          <div class="settings-row">
            <div><strong>Ce navigateur</strong><small>Session Senzio actuelle</small></div>
            <button type="button" class="button button-danger" onClick={onLogout}><Icon name="logout" /> Se déconnecter ici</button>
          </div>
          <p>Le portail Microsoft permet de consulter les connexions récentes et d’utiliser « Se déconnecter partout ».</p>
          <div class="button-row">
            <a class="button" href="https://mysignins.microsoft.com/" target="_blank" rel="noopener noreferrer">
              Voir l’activité récente <Icon name="external" />
            </a>
            <a class="button" href="https://myaccount.microsoft.com/" target="_blank" rel="noopener noreferrer">
              Gérer mes sessions Microsoft <Icon name="external" />
            </a>
          </div>
        </div>
      </div>}

      {tab === 'privacy' && <div class="settings-section">
        <h1>Confidentialité</h1>
        <p class="settings-subtitle">Choisis qui pourra voir ta présence dans Senzio.</p>
        <div class="settings-box">
          <label class="field">Qui peut voir mon statut en ligne ?
            <select value={presenceVisibility ?? ''} disabled={!enabled || saving || !presenceVisibility} onChange={(event) => {
              const selected = event.currentTarget.value as PresenceVisibility
              event.currentTarget.value = presenceVisibility ?? ''
              void save(() => updatePresence(selected), 'Préférence enregistrée pour ton compte.')
            }}>
              {!presenceVisibility && <option value="">Chargement…</option>}
              <option value="all">Tout le monde</option>
              <option value="hidden">Personne</option>
            </select>
          </label>
          <ul>
            <li>« Tout le monde » inclut tous les utilisateurs de Senzio.</li>
            <li>« Personne » masque ton indicateur de présence aux autres utilisateurs.</li>
          </ul>
        </div>
        {saveError && <p class="form-error" role="alert">{saveError}</p>}
        <p class="settings-feedback" role="status">{saving ? 'Enregistrement…' : feedback}</p>
      </div>}

      {tab === 'files' && <div class="settings-section">
        <h1>Formats de fichiers acceptés</h1>
        <div class="settings-box">
          <h2>Pièces jointes</h2>
          <p>JPEG, PNG, GIF, WebP et PDF. Taille maximale de 10 Mio par fichier.</p>
        </div>
        <div class="settings-box">
          <h2>Photos de profil</h2>
          <p>{avatarFormats}</p>
        </div>
      </div>}

      {tab === 'calls' && <div class="settings-section">
        <h1>Appels</h1>
        <p class="settings-subtitle">Vérifie tes périphériques avant de rejoindre un appel.</p>
        <div class="settings-box">
          <div class="button-row">
            <button type="button" class="button" onClick={() => setTestingDevices(true)}>
              <Icon name="camera" /> Tester le micro et la caméra
            </button>
          </div>
        </div>
        {testingDevices && <DevicePreview me={me} onClose={() => setTestingDevices(false)} />}
      </div>}
    </section>
  </main>
}
