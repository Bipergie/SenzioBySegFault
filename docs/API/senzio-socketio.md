# Événements Socket.IO de Senzio

Le temps réel passe par Socket.IO, sur le même serveur que l'API REST. Le code est dans
[`apps/backend/src/entrypoints/socket-handlers.ts`](../../apps/backend/src/entrypoints/socket-handlers.ts).

Les messages restent enregistrés dans PostgreSQL : après une coupure, le client rattrape ce qu'il a manqué
avec `GET /api/v1/conversations/{id}/messages?after=<dernier message reçu>` et dédoublonne par `id`.

## Connexion

```ts
import { io } from 'socket.io-client'

const socket = io(origin, { auth: (callback) => getAccessToken().then((token) => callback({ token })) })
```

- Le jeton d'accès Entra est vérifié au handshake (même vérification que l'API REST).
- Refus : événement `connect_error` avec `err.data = { statusCode, code }` (`401 invalid_token`,
  `403 account_suspended`…). À l'expiration du jeton, le client se reconnecte avec un jeton renouvelé.
- Chaque connexion rejoint automatiquement le salon personnel de l'utilisateur : il reçoit les nouveaux
  messages de toutes ses conversations sans rien faire de plus.

## Accusés de réception

Chaque événement envoyé par le client accepte un dernier argument, une fonction appelée par le serveur :

```ts
const reponse = await socket.timeout(5000).emitWithAck('send_message', { ... })
// { ok: true, ... }  ou  { ok: false, error: { code, message } }
```

| Code d'erreur | Signification |
| --- | --- |
| `invalid_payload` | Données mal formées (pas un objet, UUID invalide, mauvais type). |
| `not_found` | Conversation ou appel absent ou inaccessible, ou salon non rejoint (pour `typing`). |
| `conversation_archived` | Conversation archivée : on ne peut plus y écrire. |
| `invalid_message` | Ni texte ni pièce jointe, ou texte de plus de 4000 caractères. |
| `invalid_file` | Pièce jointe indisponible pour le message (salon, auteur, état ou rattachement). |
| `invalid_reply` | `repond_a_id` inconnu, non visible ou d'une autre conversation. |
| `send_id_conflict` | `id_envoi_client` déjà utilisé par l'utilisateur pour un message d'une autre conversation. |
| `call_busy` | Un participant a déjà une invitation ou un appel en cours. |
| `call_unavailable` | L'interlocuteur est hors ligne ou a perdu sa connexion avant de recevoir l'invitation. |
| `invalid_call_state` | Réponse envoyée par l'appelant, réponse en double ou candidat ICE envoyé par le destinataire avant sa réponse. |
| `rate_limited` | Plus de 100 événements en 10 secondes sur cette connexion. |
| `internal_error` | Erreur du serveur (détail dans les journaux du backend). |

## Client → serveur

| Événement | Données | Réponse `ok: true` | Règles |
| --- | --- | --- | --- |
| `join_room` | `{ conversation_id }` | `{ ok: true }` | Accès à la conversation (paire privée ou membre actif du groupe). Sert à recevoir `typing` pour la conversation ouverte à l'écran. |
| `leave_room` | `{ conversation_id }` | `{ ok: true }` | Quitter le salon quand on change de conversation. `join_room`, `leave_room` et `typing` d'une même connexion sont traités dans l'ordre d'envoi. |
| `send_message` | `{ conversation_id, id_envoi_client, texte?, file_ids?, repond_a_id? }` | `{ ok: true, message }` | `id_envoi_client` : UUID généré par le navigateur ; un renvoi avec le même identifiant renvoie le message déjà enregistré, sans doublon, et le rediffuse (rattrape une diffusion perdue si le serveur s'est arrêté juste après l'enregistrement). `texte` : 1 à 4000 caractères s'il est seul. `file_ids` : jusqu'à 10 identifiants distincts de pièces jointes validées déposées par l'auteur pour ce salon. Le rattachement est effectué dans la transaction du message. `repond_a_id` : message visible de la même conversation. Conversation non archivée. |
| `typing` | `{ conversation_id, typing }` (booléen) | `{ ok: true }` | Seulement dans un salon rejoint avec `join_room`, et si l'utilisateur est toujours membre (vérifié à chaque envoi). Envoyer `true` au début de la saisie et `false` à l'envoi ou après quelques secondes sans frappe. |

`message` a le même format que dans l'API REST (`Message` dans
[`openapi.yaml`](../../apps/backend/openapi/openapi.yaml)) : `id`, `conversation_id`, `auteur_id`, `id_envoi_client`,
`texte`, `repond_a_id`, `mentions`, `reactions`, `pieces_jointes`, `envoye_le` (UTC à la microseconde)…

`id_envoi_client` permet à l'expéditeur de reconnaître son propre message dans `new_message` ou dans l'historique,
même si l'accusé de réception s'est perdu : il retire alors la copie en attente qui porte le même identifiant.

## Appels WebRTC à deux (RTC-02)

Les appels réutilisent le socket authentifié par Entra. Le serveur déduit le destinataire de la paire
d'une conversation privée ouverte et vérifie que les deux comptes sont actifs. Il adresse l'offre à
la connexion la plus récente de ce destinataire, même si la conversation est fermée à l'écran.
Seuls le socket initiateur et ce socket destinataire participent à la négociation. Chaque utilisateur
peut avoir un seul appel à la fois, sonnerie comprise.

### Client → serveur

| Événement | Données | Règles |
| --- | --- | --- |
| `call_offer` | `{ call_id, conversation_id, type, description, camera_enabled?, resume_token? }` | L'appelant génère un UUID `call_id`. Le média vaut `audio` ou `video`. La description SDP a le type `offer`. |
| `call_answer` | `{ call_id, description, camera_enabled?, resume_token? }` | Le destinataire fournit une description SDP de type `answer`. |
| `ice_candidate` | `{ call_id, candidate }` | Candidat ICE non vide avec `sdpMid` ou `sdpMLineIndex`. L'appelant peut l'envoyer après l'accusé de l'offre, le destinataire après l'accusé de sa réponse. Chaque navigateur attend la description distante avant d'appliquer les candidats reçus. |
| `call_camera` | `{ call_id, camera_enabled }` | Actualise l’état de la caméra dans cet appel vidéo et le communique au correspondant. |
| `call_resume` | `{ call_id, resume_token, camera_enabled }` | Rattache une connexion rétablie à un appel actif. L’accusé contient aussi le dernier état de la caméra distante, s’il est connu. |
| `hangup` | `{ call_id, reason? }` | `hangup` par défaut, ou `failed` pour signaler un échec WebRTC. |

Un envoi valide est acquitté par `{ ok: true }`. Le serveur relit les droits sur la conversation
avant de relayer la signalisation. Les descriptions sont des objets `{ type, sdp }` et les candidats
suivent le format de `RTCIceCandidate.toJSON()`.

### Serveur → client

| Événement | Données | Destinataire |
| --- | --- | --- |
| `call_offer` | `{ call_id, conversation_id, type, user_id, user_name, description, camera_enabled? }` | Socket du destinataire. L'identifiant et le nom de l'appelant proviennent de son profil authentifié. |
| `call_answer` | `{ call_id, conversation_id, description, camera_enabled? }` | Socket de l'appelant. |
| `ice_candidate` | `{ call_id, conversation_id, candidate }` | Socket de l'autre participant. |
| `call_camera` | `{ call_id, conversation_id, camera_enabled }` | Connexion de l’autre participant de l’appel vidéo. |
| `hangup` | `{ call_id, conversation_id, issue }` | Sockets de l'appel encore connectés et autorisés. |

L'issue est `refuse` si le destinataire décline, `annule` si l'appelant annule avant réponse,
`manque` après 45 secondes de sonnerie, `abouti` après un raccrochage suivant une réponse et
`interrompu` en cas de déconnexion durable ou d’échec. Après une coupure de transport, chaque
participant ayant transmis un `resume_token` lors de la négociation a 15 secondes pour reprendre
un appel déjà accepté. Le jeton est propre à sa session d’appel et n’est pas relayé. PostgreSQL
conserve la tentative et son issue.
Les descriptions SDP et les candidats ICE ne sont conservés que le temps de leur transmission.
Les deux navigateurs récupèrent séparément les URI STUN/TURN et les identifiants temporaires via
`GET /api/v1/calls/turn-credentials` avant d'établir la connexion WebRTC.

Le [rapport RTC-02](../rtc-02-rapport.md) présente le schéma de séquence et les vérifications.

## Serveur → client

| Événement | Données | Destinataires |
| --- | --- | --- |
| `new_message` | `Message` | Toutes les connexions des utilisateurs qui peuvent lire ce message, expéditeur compris (ses autres onglets) : mêmes droits que l'historique REST (dans un groupe, membres actifs entrés avant l'envoi). Le client dédoublonne par `id`. |
| `conversation_changed` | `{ conversation_id }` | Recharge REST après un changement d’accès, un renommage ou l’avancement du repère de lecture de l’interlocuteur en privé. |
| `reactions_changed` | `{ id, conversation_id, reactions, reactions_version }` | Toutes les connexions autorisées à lire le message. Le client conserve la version la plus récente. |
| `profile_changed` | — | Recharge l’annuaire après une modification de photo ou des contacts autorisés. |
| `own_profile_changed` | — | Recharge le profil courant sur les connexions du compte concerné. |
| `typing` | `{ conversation_id, user_id, typing }` | Les autres connexions du salon de la conversation dont l'utilisateur est encore membre (les connexions d'un membre retiré quittent le salon). `typing: false` est aussi envoyé quand une connexion se ferme, avec les mêmes contrôles. |
| `user_status` | `{ user_id, online }` | Destinataires autorisés par la préférence serveur du titulaire. `true` à la première connexion et `false` à la dernière déconnexion. Une valeur `null` retire l’indicateur devenu indisponible. |
| `presence_snapshot` | Tableau de `{ user_id, online }` | Remplace les statuts du client quand ses conversations modifient ses droits de consultation. |

## Limites connues

- La présence est comptée en mémoire du processus backend. C'est suffisant car l'architecture prévoit un seul
  backend (une VM APP, sans Redis) : un redémarrage du backend remet la présence à zéro, puis les clients se
  reconnectent et la reconstruisent.
- Les mentions ne sont pas encore prises en charge par `send_message`
  (tickets fichiers et mentions).
