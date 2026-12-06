# Senzio V1 – Catalogue des endpoints REST

> **Statut : proposition déduite de l'architecture.**
>
> **Référence de contrat.** [OpenAPI](../../apps/backend/openapi/openapi.yaml) décrit les routes REST mises en service. Les routes absentes d’OpenAPI restent des propositions.

## 1. Conventions générales

| Sujet | Convention |
| --- | --- |
| **Base URL** | `https://segfault.isen.fedyna.fr/api/v1` (staging : même schéma sur le domaine de staging) ⚠️ préfixe à confirmer |
| **Authentification** | `Authorization: Bearer <jeton d'accès Entra>`, obtenu côté navigateur par MSAL (OIDC code + PKCE, F01). L'API valide signature, issuer, audience et expiration. L'identité est résolue par `(entra_tenant_id, entra_object_id)`. Il n'existe **pas** d'endpoint de login côté REST. |
| **Droits** | Contrôlés par le module concerné sur chaque conversation ou fichier. Une conversation n'est accessible qu'à ses membres (paire privée ou adhésion active), y compris pour un administrateur de la plateforme. |
| **Identifiants** | `{id}` = identifiant technique de l'entité (UUID). |
| **Pagination** | Par curseur : `limit` (défaut 50, max 100) + `before` / `after` (identifiant de l'élément repère). Réponse : `{ items: [...], next_cursor }`. ⚠️ |
| **Idempotence** | `POST /conversations/{id}/messages` exige `id_envoi_client` ; le couple `(auteur_id, id_envoi_client)` est unique, un renvoi ne crée pas de doublon. |
| **Erreurs** | `400` paramètre invalide · `401` jeton absent/invalide · `403` droit insuffisant · `404` ressource absente ou non visible · `409` conflit (contrainte d'unicité, propriétaire, etc.) · `413` fichier trop gros · `415` type de fichier refusé · `429` limitation de débit (Traefik). |

### Énumérations

| Champ | Valeurs |
| --- | --- |
| `type` (conversation) | `privee`, `groupe` |
| `role` (adhésion de groupe) | `proprietaire`, `admin`, `membre` |
| `role` (plateforme) | `membre`, `administrateur` |
| `etat_compte` | `actif`, `suspendu` |
| `type_profil` (affichage) | ex. `etudiant`, `enseignant` |
| `usage` (fichier) | `avatar`, `piece_jointe` |
| `etat` (fichier) | `en_attente`, `valide`, `refuse`, `retire` |
| `type` (appel) | `audio`, `video` |
| `issue` (appel) | `abouti`, `refuse`, `manque`, `annule`, `interrompu` |

## 2. Index des endpoints

| # | Méthode | Chemin | Module | Objet |
| --- | --- | --- | --- | --- |
| I1 | GET | `/me` | Identité | Profil courant |
| I2 | PATCH | `/me` | Identité | Modifier son profil (avatar) |
| I3 | GET | `/users` | Identité | Rechercher des utilisateurs |
| I4 | GET | `/users/{userId}` | Identité | Profil d'un utilisateur |
| I5 | GET | `/users/{userId}/avatar` | Identité / Fichiers | URL signée de l'avatar |
| I6 | GET | `/admin/users` ⚠️ | Identité | Lister les comptes (admin) |
| I7 | PATCH | `/admin/users/{userId}` ⚠️ | Identité | Rôle / état du compte (admin) |
| C1 | GET | `/conversations` | Salons et messages | Lister mes conversations |
| C2 | POST | `/conversations` | Salons et messages | Créer une conversation privée ou un groupe |
| C3 | GET | `/conversations/{id}` | Salons et messages | Détail d'une conversation |
| C4 | PATCH | `/conversations/{id}` | Salons et messages | Renommer un groupe |
| C5 | PUT | `/conversations/{id}/archive` ⚠️ | Salons et messages | Archiver |
| C6 | DELETE | `/conversations/{id}/archive` ⚠️ | Salons et messages | Désarchiver |
| M1 | GET | `/conversations/{id}/members` | Salons et messages | Lister les membres |
| M2 | POST | `/conversations/{id}/members` | Salons et messages | Ajouter des membres |
| M3 | PATCH | `/conversations/{id}/members/{userId}` | Salons et messages | Changer le rôle d'un membre |
| M4 | DELETE | `/conversations/{id}/members/{userId}` | Salons et messages | Retirer un membre / quitter |
| M5 | POST | `/conversations/{id}/ownership` | Salons et messages | Transférer la propriété |
| S1 | GET | `/conversations/{id}/follow` | Salons et messages | Lire mon suivi (lu, notifications) |
| S2 | PATCH | `/conversations/{id}/follow` | Salons et messages | Avancer le repère de lecture / notifications |
| G1 | GET | `/conversations/{id}/messages` | Salons et messages | Historique paginé |
| G2 | ~~POST~~ | ~~`/conversations/{id}/messages`~~ | Salons et messages | Envoyer un message : **par Socket.IO** (`send_message`), pas de route REST |
| G3 | GET | `/messages/{messageId}` | Salons et messages | Détail d'un message |
| G4 | PATCH | `/messages/{messageId}` | Salons et messages | Modifier un message |
| G5 | DELETE | `/messages/{messageId}` | Salons et messages | Retirer un message |
| R1 | GET | `/messages/{messageId}/reactions` | Salons et messages | Lister les réactions |
| R2 | PUT | `/messages/{messageId}/reactions/{emoji}` | Salons et messages | Ajouter ma réaction |
| R3 | DELETE | `/messages/{messageId}/reactions/{emoji}` | Salons et messages | Retirer ma réaction |
| F1 | POST | `/files` | Fichiers | Téléverser un fichier |
| F2 | GET | `/files/{fileId}` | Fichiers | Métadonnées d'un fichier |
| F3 | GET | `/files/{fileId}/download` | Fichiers | URL signée de téléchargement |
| F4 | DELETE | `/files/{fileId}` | Fichiers | Retirer un fichier |
| A1 | GET | `/conversations/{id}/calls` | Appels et QoS | Historique des appels d'une conversation privée |
| A2 | GET | `/calls/turn-credentials` | Appels et QoS | Identifiants TURN temporaires |
| A3 | POST | `/calls/{callId}/qos` ⚠️ | Appels et QoS | Remonter des mesures de qualité |
| X1 | GET | `/health` ⚠️ | Exploitation | Sonde de santé |
| X2 | GET | `/metrics` | Exploitation | Métriques Prometheus (réseau interne) |

**Total : 37 endpoints** (dont 6 ⚠️ à valider).

## 3. Détail par module

Légende des paramètres : **Path** = dans l'URL · **Query** = chaîne de requête · **Body** = JSON (sauf mention) · `*` = obligatoire.

### 3.1 Identité et accès

| # | Endpoint | Paramètres | Réponse | Droits / règles |
| --- | --- | --- | --- | --- |
| I1 | `GET /me` | – | `200` utilisateur : `id`, `prenom`, `nom`, `email`, `avatar_file_id?`, `role`, `etat_compte`, `type_profil?` | Tout utilisateur authentifié. Profil créé au premier accès et retrouvé par `(tid, oid)`. |
| I2 | `PATCH /me` | **Body** : `avatar_file_id` (id d'un fichier `usage=avatar` validé téléversé par moi, ou `null` pour retirer) | `200` utilisateur | Le fichier doit être validé et appartenir au propriétaire du profil. La sélection se fait dans une transaction. |
| I3 | `GET /users` | **Query** : `q` (nom, prénom ou e-mail), `limit`, `after` | `200` liste d'utilisateurs (profil public) | Page `{ items, next_cursor }` des comptes actifs. Reprendre le curseur dans `after`. Les profils de l’annuaire contiennent seulement l’identifiant Senzio, le nom, le prénom et l’e-mail. |
| I4 | `GET /users/{userId}` | **Path** : `userId`* | `200` profil public | Authentifié. |
| I5 | `GET /users/{userId}/avatar` | **Path** : `userId`* | `200` `{ url, expires_at }` (URL signée courte) | Visible par tous les utilisateurs authentifiés. Seul l'avatar **courant** est servi. `404` si aucun. |
| I6 | `GET /admin/users` | **Query** : `q`, `role`, `etat_compte`, `limit`, `after` | `200` page `{ items, next_cursor }` | Rôle `administrateur`. |
| I7 | `PATCH /admin/users/{userId}` | **Path** : `userId`* · **Body** : `role` (`membre`\|`administrateur`), `etat_compte` (`actif`\|`suspendu`) | `200` utilisateur | Rôle `administrateur`. L’administration des comptes ne modifie aucun droit sur les conversations. Une suspension ferme les connexions Socket.IO ouvertes. Un administrateur ne peut pas se rétrograder ni se suspendre. |

### 3.2 Salons et messages – conversations, membres, suivi

| # | Endpoint | Paramètres | Réponse | Droits / règles |
| --- | --- | --- | --- | --- |
| C1 | `GET /conversations` | **Query** : `type` (`privee`\|`groupe`), `archived` (bool, défaut `false`), `limit`, `after` | `200` conversations avec dernier message, compteur de non-lus (via suivi) | Seules les conversations où je suis dans la paire ou membre actif. |
| C2 | `POST /conversations` | **Body** : `type`* ; si `privee` : `participant_id`* ; si `groupe` : `titre`*, `member_ids[]` | `201` conversation créée (ou `200` si la paire privée existe déjà) | Privée : 2 utilisateurs distincts, paire ordonnée unique même après archivage. Groupe : `titre` obligatoire, le créateur devient `proprietaire`. |
| C3 | `GET /conversations/{id}` | **Path** : `id`* | `200` conversation : `type`, `titre?`, `creee_par_id`, `creee_le`, `archivee_le?`, participants | Membre ou participant de la paire. |
| C4 | `PATCH /conversations/{id}` | **Path** : `id`* · **Body** : `titre` | `200` conversation | Groupe uniquement ; propriétaire ou admin du groupe. |
| C5 ⚠️ | `PUT /conversations/{id}/archive` | **Path** : `id`* | `204` | Pose `archivee_le`. Propriétaire/admin pour un groupe ; participant pour une privée. |
| C6 ⚠️ | `DELETE /conversations/{id}/archive` | **Path** : `id`* | `204` | Réouvre la conversation. |
| M1 | `GET /conversations/{id}/members` | **Path** : `id`* · **Query** : `include_former` (bool, défaut `false`), `limit`, `after` | `200` adhésions : `user_id`, `role`, `entree_le`, `sortie_le?` | Groupe uniquement. Membre actif. La réponse contient `{ items, next_cursor }` et chaque entrée expose les noms du membre. |
| M2 | `POST /conversations/{id}/members` | **Path** : `id`* · **Body** : `user_ids[]`* | `201` adhésions créées | Propriétaire ou admin. Une seule adhésion ouverte par utilisateur et groupe (`409` sinon). Une réadhésion ouvre une nouvelle période : l'historique visible repart de la dernière entrée. |
| M3 | `PATCH /conversations/{id}/members/{userId}` | **Path** : `id`*, `userId`* · **Body** : `role`* (`admin`\|`membre`) | `200` adhésion | Réservé au propriétaire du groupe. Le rôle `proprietaire` ne se change que par M5. |
| M4 | `DELETE /conversations/{id}/members/{userId}` | **Path** : `id`*, `userId`* | `204` (pose `sortie_le`) | Quitter (soi-même) ou retirer un membre (propriétaire/admin). Le propriétaire doit d'abord transférer (M5), sinon `409`. Le groupe est verrouillé dans la transaction. |
| M5 | `POST /conversations/{id}/ownership` | **Path** : `id`* · **Body** : `new_owner_id`* | `200` | Propriétaire actuel uniquement ; la cible doit être membre et son compte doit être actif. L’ancien propriétaire devient administrateur du groupe. |
| S1 | `GET /conversations/{id}/follow` | **Path** : `id`* | `200` `{ dernier_message_lu_id?, notifications_actives }` | Mon suivi uniquement (un par utilisateur et conversation). |
| S2 | `PATCH /conversations/{id}/follow` | **Path** : `id`* · **Body** : `dernier_message_lu_id`, `notifications_actives` | `200` suivi | Le repère doit appartenir à la même conversation et ne peut **qu'avancer** (message plus récent) ; un repère en retard est ignoré sans erreur. |

### 3.3 Salons et messages – messages et réactions

| # | Endpoint | Paramètres | Réponse | Droits / règles |
| --- | --- | --- | --- | --- |
| G1 | `GET /conversations/{id}/messages` | **Path** : `id`* · **Query** : `limit`, `before` (id message, pages plus anciennes), `after` (id message, rattrapage après coupure Socket.IO) | `200` messages : `id`, `auteur_id`, `texte?`, `repond_a_id?`, `mentions[]`, `reactions` (agrégées), `pieces_jointes[]`, `envoye_le`, `modifie_le?`, `retire_le?` | Dans un groupe, historique visible **à partir de la dernière entrée** du membre (pièces jointes comprises). Un message retiré garde sa position, sans contenu. |
| G2 | **Remplacé par l'événement Socket.IO `send_message`** ([senzio-socketio.md](senzio-socketio.md)). Règles conservées pour cet événement. | **Données** : `conversation_id`* · `id_envoi_client`*, `texte?`, `repond_a_id?`, `mention_user_ids[]?`, `file_ids[]?` | Accusé de réception `{ ok: true, message }` (le message existant en cas de renvoi) | `texte` **ou** au moins une pièce jointe validée requis. `repond_a_id` : message antérieur visible de la **même** conversation. Mentions : membres de la conversation, une fois par message. `file_ids` : fichiers `piece_jointe` validés, téléversés par moi, non encore rattachés ; rattachement dans la même transaction. Diffusion `new_message` aux membres connectés. Les mentions restent à implémenter. |
| G3 | `GET /messages/{messageId}` | **Path** : `messageId`* | `200` message | Accès à la conversation et message visible. |
| G4 | `PATCH /messages/{messageId}` | **Path** : `messageId`* · **Body** : `texte`* | `200` message (renseigne `modifie_le`) | Auteur uniquement, message non retiré. |
| G5 | `DELETE /messages/{messageId}` | **Path** : `messageId`* | `204` (renseigne `retire_le`) | Auteur (modération par admin de groupe à confirmer). Bloque les **nouveaux** liens de téléchargement des pièces jointes. |
| R1 | `GET /messages/{messageId}/reactions` | **Path** : `messageId`* | `200` liste `{ emoji, user_ids[], count }` | Accès au message. |
| R2 | `PUT /messages/{messageId}/reactions/{emoji}` | **Path** : `messageId`*, `emoji`* (encodé en URL) | `204` (idempotent) | Un utilisateur peut poser plusieurs emojis différents ; unicité `(message_id, utilisateur_id, emoji)`. |
| R3 | `DELETE /messages/{messageId}/reactions/{emoji}` | **Path** : `messageId`*, `emoji`* | `204` | Retire uniquement ma réaction. |

> Les **mentions** n'ont pas d'endpoint propre : elles sont créées avec le message (`mention_user_ids` dans l'événement `send_message`, G2).

### 3.4 Fichiers

| # | Endpoint | Paramètres | Réponse | Droits / règles |
| --- | --- | --- | --- | --- |
| F1 | `POST /files` | **Body** `multipart/form-data` : `file`* (binaire), `usage`* (`avatar`\|`piece_jointe`), `conversation_id` (requis si `piece_jointe`) | `201` fichier : `id`, `usage`, `etat`, `nom_original`, `type_mime`, `taille_octets` | Pour `piece_jointe` : droit de publier dans la conversation (vérifié auprès de Salons et messages, F09). Contrôle de taille (`413`) et de type (`415`). Octets envoyés au bucket privé (F10), métadonnées en PostgreSQL. État `en_attente` puis `valide` après écriture (ou `refuse` en cas d'échec). |
| F2 | `GET /files/{fileId}` | **Path** : `fileId`* | `200` métadonnées (sans clé d'objet) | Téléverseur, ou accès au message rattaché ; avatar courant : tout authentifié. |
| F3 | `GET /files/{fileId}/download` | **Path** : `fileId`* | `200` `{ url, expires_at }` (URL signée de 5 minutes vers le stockage privé) | Fichier à l'état `valide` (`etat = valide`, sinon `404`) **et** accès au message rattaché (message non retiré), ou fichier = avatar courant. Le navigateur télécharge ensuite **directement** auprès de Cloud Storage ou MinIO en local. |
| F4 | `DELETE /files/{fileId}` | **Path** : `fileId`* | `204` (état `retire`) | Téléverseur uniquement. |

F1 accepte les images JPEG, PNG, GIF et WebP et limite les avatars à 5 Mio.
Les pièces jointes acceptent aussi les PDF et sont limitées à 10 Mio. Le nettoyage supprime les fichiers sans message ni profil à partir de 24 heures.
Le type MIME est vérifié à partir des octets. Un échec du stockage donne `503` et le fichier reste indisponible.
Pour publier une pièce jointe, transmettre son identifiant dans `file_ids` à `send_message` dans le même salon.

### 3.5 Appels et QoS

> La création, l'acceptation, le refus et la signalisation WebRTC des appels passent par **Socket.IO**, pas par REST. Le REST sert à l'historique et aux identifiants TURN.

| # | Endpoint | Paramètres | Réponse | Droits / règles |
| --- | --- | --- | --- | --- |
| A1 | `GET /conversations/{id}/calls` | **Path** : `id`* · **Query** : `issue`, `type` (`audio`\|`video`), `limit`, `before` | `200` appels : `id`, `initiateur_id`, `type`, `lance_le`, `debut_le?`, `fin_le?`, `issue` | Conversation **privée** uniquement ; participant de la paire. L'autre membre est le destinataire. `debut_le` vide pour un appel manqué. |
| A2 | `GET /calls/turn-credentials` | – | `200` `{ username, credential, ttl, uris[] }`, `503` si TURN est désactivé | Authentifié. Identifiants HMAC valables 3 600 secondes, réponse `Cache-Control: no-store`. URI STUN et TURN sur UDP/TCP. Quotas côté coturn. |
| A3 ⚠️ | `POST /calls/{callId}/qos` | **Path** : `callId`* · **Body** : `samples[]` (débit, perte, RTT, gigue, type de chemin direct/relais) | `202` | Participant de l'appel. Alimente le worker Python QoS à la demande. Endpoint déduit, non décrit dans les documents. |

### 3.6 Exploitation

| # | Endpoint | Paramètres | Réponse | Droits / règles |
| --- | --- | --- | --- | --- |
| X1 ⚠️ | `GET /health` | – | `200` `{ status }` | Public. Sonde de santé citée dans l'architecture, route exacte à confirmer. |
| X2 | `GET /metrics` | – | `200` texte Prometheus | **Réseau Compose interne uniquement** (F11), à ne pas router via Traefik. |

## 4. Hors REST (pour mémoire)

Ces fonctions sont portées par **Socket.IO** (jeton Entra validé à la connexion, reconnexion avec jeton valide à l'échéance). L'envoi des messages, leur diffusion et la présence sont décrits dans [senzio-socketio.md](senzio-socketio.md) (CHAT-02).

- Diffusion des nouveaux messages, modifications, retraits et réactions aux membres connectés.
- Présence courante.
- Invitations d'appel, décroché / refus / annulation, signalisation WebRTC (offre, réponse, candidats ICE), partage d'écran, reconnexions.

## 5. Points à confirmer avec le code

1. Préfixe réel des routes (`/api`, `/api/v1`, aucun) et langue des chemins (anglais vs français).
2. Création automatique du profil au premier appel authentifié (I1) ou provisioning séparé.
3. Politique de modération : un admin de groupe peut-il retirer le message d'autrui (G5) ou changer des rôles (M3) ?
4. Existence de A3 (remontée QoS) et de X1 (`/health`), ainsi que des endpoints d'administration I6/I7.
