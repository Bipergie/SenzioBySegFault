# Schéma PostgreSQL de Senzio

Traduction du [MCD V1](mcd-v1.md) en tables PostgreSQL, plus la table `metriques_qos_appel`
alimentée pendant les appels. Le script est dans
[`apps/backend/migrations/0001_schema_initial.sql`](../../apps/backend/migrations/0001_schema_initial.sql).

## Appliquer les migrations

```bash
docker compose up -d postgres
npm --prefix apps/backend run db:migrate    # lit DATABASE_URL dans apps/backend/.env
```

En production, la même commande tourne depuis l'image du backend : `node dist/db/migrate-cli.js`.

- Les fichiers `migrations/NNNN_nom.sql` sont appliqués dans l'ordre, chacun dans sa transaction.
- La table `migrations_appliquees` garde le nom et l'empreinte SHA-256 de chaque migration appliquée.
- **On ne modifie jamais une migration déjà appliquée** : le script refuse de continuer si son
  contenu a changé. Pour faire évoluer le schéma, on ajoute une migration numérotée.

Les tests d’intégration du schéma utilisent une base dédiée avec une clé de test.

```bash
TEST_DATABASE_URL=postgres://senzio:senzio@localhost:5432/senzio_test npm --prefix apps/backend test
```

## Tables

Les tables, les colonnes et les valeurs reprennent les noms du MCD, sans accents.
La migration `0007` ajoute `utilisateurs.nom_affiche` et permet d’enregistrer un trajet QoS indéterminé.

La migration `0008` chiffre les textes existants dans le backend et réécrit la table
`messages` sous verrou exclusif. Le contenu est stocké dans `messages.texte_chiffre`
au format binaire, avec AES-256-GCM, un nonce aléatoire et un tag authentifié lié à
l’identifiant du message. Le backend déchiffre le texte après les contrôles d’accès.
Les identifiants, dates et références de pièces jointes restent consultables en SQL.
Le backend vérifie `MESSAGE_ENCRYPTION_KEY` au démarrage à partir d’une empreinte conservée
dans `chiffrement_messages`. Les sauvegardes et journaux PostgreSQL antérieurs à la migration
peuvent encore contenir les textes en clair. Appliquer la politique de rétention prévue.

| Entité du MCD | Table |
| --- | --- |
| Utilisateur | `utilisateurs` |
| Conversation | `conversations` |
| Adhésion | `adhesions` |
| Suivi de conversation | `suivis_conversation` |
| Message | `messages` |
| Réaction | `reactions` |
| Fichier | `fichiers` (pièces jointes et photos de profil) |
| Appel | `appels` |
| *(hors MCD)* | `metriques_qos_appel` |

| Liste de valeurs | Valeurs stockées |
| --- | --- |
| `conversations.type` | `privee`, `groupe` |
| `utilisateurs.role_plateforme` | `membre`, `administrateur` |
| `utilisateurs.etat_compte` | `actif`, `suspendu` |
| `adhesions.role` | `proprietaire`, `admin`, `membre` |
| `fichiers.usage` | `avatar`, `piece_jointe` |
| `fichiers.etat` | `en_attente`, `valide`, `refuse`, `retire` |
| `appels.type_media` | `audio`, `video` |
| `appels.issue` | `abouti`, `refuse`, `manque`, `annule`, `interrompu` |

Deux colonnes techniques s'ajoutent au MCD : `adhesions.type_conversation` (toujours `groupe`) et
`appels.type_conversation` (toujours `privee`). Avec une clé étrangère vers `conversations (id, type)`,
elles empêchent d'adhérer à une conversation privée ou de lancer un appel dans un groupe.

## Règles garanties par la base

| Règle du MCD | Mécanisme |
| --- | --- |
| Identité Entra unique | `UNIQUE (entra_tenant_id, entra_object_id)` |
| Paire privée ordonnée, distincte et unique ; titre obligatoire pour un groupe | `CHECK conversations_forme_check` + `UNIQUE (participant_1_id, participant_2_id)` |
| Une adhésion ouverte par utilisateur et groupe | index unique partiel `WHERE sortie_le IS NULL` |
| Au plus un propriétaire actif par groupe | index unique partiel `WHERE role = 'proprietaire' AND sortie_le IS NULL` |
| Adhésion uniquement à un groupe, appel uniquement en privé | clé étrangère `(conversation_id, type_conversation)` → `conversations (id, type)` |
| Réponse et repère de lecture dans la même conversation | clés étrangères `(conversation_id, …)` → `messages (conversation_id, id)` |
| Renvoi idempotent | `UNIQUE (auteur_id, id_envoi_client)` |
| Un emoji donné une fois par personne et par message | `UNIQUE (message_id, utilisateur_id, emoji)` |
| Clé d'objet unique ; pièce jointe validée, rattachée à un message de son téléverseur | `UNIQUE (cle_objet)`, `CHECK`, clé étrangère `(message_id, televerse_par_id)` → `messages (id, auteur_id)` |
| Avatar téléversé par le propriétaire du profil | clé étrangère `(avatar_fichier_id, id)` → `fichiers (id, televerse_par_id)` |
| Issue posée à la clôture ; appel manqué sans heure de début ; fin après le décroché | `CHECK appels_cloture_check`, `appels_issue_demarrage_check`, `appels_fin_apres_demarrage_check` |

## Contrôle d'accès (AUTH-03)

Le module `rooms` expose les vérifications d'accès (`apps/backend/src/modules/rooms/access.ts`) :

| Fonction | Rôle |
| --- | --- |
| `getConversationAccess(db, userId, conversationId)` | Droits sur la conversation, ou `null` : paire privée, ou adhésion ouverte dans un groupe, compte `actif`. Renvoie le type de conversation et le rôle dans le groupe. |
| `canRead`, `canPost`, `canManageGroup`, `isGroupOwner` | Décisions à partir de ces droits : lire, publier, gérer le groupe (propriétaire ou admin), transférer la propriété. |
| `getVisibleMessage(db, userId, messageId)` | Le message s'il est visible (conversation accessible et, en groupe, envoyé depuis la dernière entrée), sinon `null`. Pour valider un curseur, une réponse ou un repère de lecture. |
| `visibleMessageCondition('$1', 'm')` | Condition SQL à mettre dans le `WHERE` d'une requête sur `messages m` : le message est visible par l'utilisateur `$1`. Sert à paginer l'historique (CHAT-01). |

`null` veut dire « refusé » sans préciser pourquoi : l'API répond `404`, pour ne pas révéler
l'existence d'une conversation ou d'un message. Un administrateur de la plateforme n'a aucun accès
particulier.

Pour filtrer l'historique, utiliser `visibleMessageCondition()` : la comparaison `envoye_le >= entree_le`
reste dans PostgreSQL, à la microseconde. Une date ramenée en JavaScript (`Date`) est tronquée à la
milliseconde et laisserait passer un message envoyé juste avant l'entrée du membre.

La connexion à la base est dans `apps/backend/src/shared/db.ts` (`getPool()`, `withTransaction()`).

## Règles laissées à l'API

Ces règles dépendent de plusieurs lignes ou de l'état du moment. Le module concerné les vérifie
dans une transaction :

- un groupe actif garde **au moins** un propriétaire actif (transfert et départ verrouillent le groupe) ;
- un message publié contient du texte **ou** une pièce jointe validée ;
- l'historique visible d'un groupe commence à la dernière entrée du membre ;
- le repère de lecture n'avance que vers un message plus récent ;
- l'avatar courant est un fichier `avatar` à l'état `valide` ;
- l'initiateur d'un appel fait partie de la paire privée.
