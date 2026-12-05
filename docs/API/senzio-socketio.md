# Événements Socket.IO de Senzio (CHAT-02)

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
| `not_found` | Conversation absente, non accessible, ou salon non rejoint (pour `typing`). |
| `conversation_archived` | Conversation archivée : on ne peut plus y écrire. |
| `invalid_message` | Texte vide ou de plus de 4000 caractères. |
| `invalid_reply` | `repond_a_id` inconnu, non visible ou d'une autre conversation. |
| `send_id_conflict` | `id_envoi_client` déjà utilisé par l'utilisateur pour un message d'une autre conversation. |
| `rate_limited` | Plus de 100 événements en 10 secondes sur cette connexion. |
| `internal_error` | Erreur du serveur (détail dans les journaux du backend). |

## Client → serveur

| Événement | Données | Réponse `ok: true` | Règles |
| --- | --- | --- | --- |
| `join_room` | `{ conversation_id }` | `{ ok: true }` | Accès à la conversation (paire privée ou membre actif du groupe). Sert à recevoir `typing` pour la conversation ouverte à l'écran. |
| `leave_room` | `{ conversation_id }` | `{ ok: true }` | Quitter le salon quand on change de conversation. `join_room`, `leave_room` et `typing` d'une même connexion sont traités dans l'ordre d'envoi. |
| `send_message` | `{ conversation_id, id_envoi_client, texte, repond_a_id? }` | `{ ok: true, message }` | `id_envoi_client` : UUID généré par le navigateur ; un renvoi avec le même identifiant renvoie le message déjà enregistré, sans doublon, et le rediffuse (rattrape une diffusion perdue si le serveur s'est arrêté juste après l'enregistrement). `texte` : 1 à 4000 caractères, pas seulement des espaces. `repond_a_id` : message visible de la même conversation. Conversation non archivée. |
| `typing` | `{ conversation_id, typing }` (booléen) | `{ ok: true }` | Seulement dans un salon rejoint avec `join_room`, et si l'utilisateur est toujours membre (vérifié à chaque envoi). Envoyer `true` au début de la saisie et `false` à l'envoi ou après quelques secondes sans frappe. |

`message` a le même format que dans l'API REST (`Message` dans
[`openapi.yaml`](../../apps/backend/openapi/openapi.yaml)) : `id`, `conversation_id`, `auteur_id`, `id_envoi_client`,
`texte`, `repond_a_id`, `mentions`, `reactions`, `pieces_jointes`, `envoye_le` (UTC à la microseconde)…

`id_envoi_client` permet à l'expéditeur de reconnaître son propre message dans `new_message` ou dans l'historique,
même si l'accusé de réception s'est perdu : il retire alors la copie en attente qui porte le même identifiant.

## Serveur → client

| Événement | Données | Destinataires |
| --- | --- | --- |
| `new_message` | `Message` | Toutes les connexions des utilisateurs qui peuvent lire ce message, expéditeur compris (ses autres onglets) : mêmes droits que l'historique REST (dans un groupe, membres actifs entrés avant l'envoi). Le client dédoublonne par `id`. |
| `typing` | `{ conversation_id, user_id, typing }` | Les autres connexions du salon de la conversation dont l'utilisateur est encore membre (les connexions d'un membre retiré quittent le salon). `typing: false` est aussi envoyé quand une connexion se ferme, avec les mêmes contrôles. |
| `user_status` | `{ user_id, online }` | Les contacts de l'utilisateur : personnes avec qui il partage une conversation (paire privée ou groupe dont les deux sont membres actifs). `online: true` à sa première connexion, `false` à la fermeture de la dernière (plusieurs onglets = une seule présence). À la connexion, le client reçoit aussi un `user_status` pour chacun de ses contacts déjà en ligne. |

## Limites connues

- La présence est comptée en mémoire du processus backend. C'est suffisant car l'architecture prévoit un seul
  backend (une VM APP, sans Redis) : un redémarrage du backend remet la présence à zéro, puis les clients se
  reconnectent et la reconstruisent.
- L'envoi de pièces jointes et les mentions ne sont pas encore pris en charge par `send_message`
  (tickets fichiers et mentions).
