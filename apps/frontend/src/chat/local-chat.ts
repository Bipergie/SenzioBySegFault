export type Accent = 'violet' | 'ocean' | 'rose' | 'menthe'
export type TextSize = 'small' | 'medium' | 'large'
export type Theme = 'dark' | 'light'
export type PresenceVisibility = 'all' | 'hidden'

export type Identity = { id: string; name: string; email: string }

export type Preferences = {
  accent: Accent
  textSize: TextSize
  theme: Theme
}

export type UserProfile = {
  id: string
  prenom: string
  nom: string
  email?: string | null
  avatar_file_id?: string | null
  nom_affiche?: string | null
  presence_visibility?: PresenceVisibility
}

export type AdminAccount = UserProfile & {
  role: 'membre' | 'administrateur'
  etat_compte: 'actif' | 'suspendu'
}
export type AccountUpdate = Partial<Pick<AdminAccount, 'role' | 'etat_compte'>>

export type Member = {
  id: string
  name: string
  color: string
  online: boolean | null
  avatar?: string | null
}

export type Conversation = {
  id: string
  type: 'privee' | 'groupe'
  titre?: string | null
  creee_par_id: string
  participant_ids?: string[]
  creee_le: string
  archivee_le?: string | null
  derniere_activite: string
  dernier_message?: Message | null
  non_lus: number
  notifications_actives?: boolean
  peer_read?: Pick<Message, 'id' | 'envoye_le'> | null
}

export type ReactionUpdate = Pick<Message, 'id' | 'conversation_id' | 'reactions' | 'reactions_version'>
export type ReactionSummary = { emoji: string; count: number; user_ids: string[] }

export type FileMeta = {
  id: string
  usage: 'avatar' | 'piece_jointe'
  etat: 'en_attente' | 'valide' | 'refuse' | 'retire'
  nom_original: string
  type_mime: string | null
  taille_octets: number | null
}

export type Message = {
  id: string
  conversation_id: string
  auteur_id: string
  texte?: string | null
  repond_a_id?: string | null
  reactions?: ReactionSummary[]
  reactions_version?: number
  pieces_jointes?: FileMeta[]
  envoye_le: string
  retire_le?: string | null
}

export type PendingMessage = Message & { id_envoi_client: string; pending: true }
export type ThreadMessage = Message | PendingMessage

export type GroupRole = 'proprietaire' | 'admin' | 'membre'
export type Membership = {
  user_id: string; role: GroupRole; entree_le: string; sortie_le?: string | null; prenom?: string; nom?: string; nom_affiche?: string | null
}

export const accents: { value: Accent; label: string }[] = [
  { value: 'violet', label: 'Violet' },
  { value: 'ocean', label: 'Océan' },
  { value: 'rose', label: 'Rose' },
  { value: 'menthe', label: 'Menthe' },
]

export const MAX_MESSAGE_LENGTH = 4000

const defaults: Preferences = { accent: 'violet', textSize: 'medium', theme: 'dark' }
const preferenceKey = (id: string) => `senzio:profile:v1:${id}`
const legacyChatKey = (id: string) => `senzio:chat:v1:${id}`

export function loadPreferences(id: string): Preferences {
  try {
    const saved = localStorage.getItem(preferenceKey(id))
    const legacy = saved === null ? localStorage.getItem(legacyChatKey(id)) : null
    const value = saved ? JSON.parse(saved) as Partial<Preferences> | null
      : legacy ? (JSON.parse(legacy) as { profile?: Partial<Preferences> } | null)?.profile : null
    // L’ancien profil pouvait contenir des données personnelles et un avatar en base64.
    return {
      accent: value?.accent ?? defaults.accent,
      textSize: value?.textSize ?? defaults.textSize,
      theme: value?.theme === 'light' ? 'light' : 'dark',
    }
  } catch {
    return defaults
  }
}

export function savePreferences(id: string, preferences: Preferences): boolean {
  try {
    localStorage.setItem(preferenceKey(id), JSON.stringify(preferences))
    return true
  } catch {
    return false
  }
}

export function clearLegacyChat(id: string) {
  for (const getStorage of [() => window.localStorage, () => window.sessionStorage]) {
    try {
      getStorage().removeItem(legacyChatKey(id))
    } catch {
      // Une restriction de stockage ne bloque pas la déconnexion.
    }
  }
}

export function displayName(user: UserProfile): string {
  return user.nom_affiche || [user.prenom, user.nom].filter(Boolean).join(' ').trim() || 'Membre Senzio'
}

export function conversationTitle(conversation: Conversation, myId: string, people: Record<string, Member>) {
  if (conversation.type === 'groupe') return conversation.titre ?? 'Groupe'
  const peer = conversation.participant_ids?.find((id) => id !== myId)
  return (peer && people[peer]?.name) || 'Discussion privée'
}

export function messageText(message: Message) {
  if (message.retire_le) return 'Message retiré'
  return message.texte ?? message.pieces_jointes?.map((file) => file.nom_original).join(', ') ?? ''
}

export function compareMessages(a: Pick<Message, 'id' | 'envoye_le'>, b: Pick<Message, 'id' | 'envoye_le'>) {
  return a.envoye_le.localeCompare(b.envoye_le) || a.id.localeCompare(b.id)
}

export function sortMessages<T extends Message>(messages: T[]): T[] {
  return [...messages].sort(compareMessages)
}

export function toMicrosecondTimestamp(date: Date) {
  // Les messages en attente utilisent le même format UTC que les messages reçus.
  return date.toISOString().replace(/Z$/, '000Z')
}

export function initials(name: string) {
  return name.trim().split(/\s+/).slice(0, 2).map((part) => part[0] ?? '').join('').toLocaleUpperCase('fr') || 'SZ'
}
