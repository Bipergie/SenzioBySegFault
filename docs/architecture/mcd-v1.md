# Modèle de données de Senzio V1

Le modèle couvre les profils avec photo, la messagerie privée et de groupe,
les pièces jointes et l’historique des appels à deux. Chaque entité indique
ses champs et leurs types PostgreSQL.

[Télécharger le MCD V1 éditable dans Draw.io](senzio-v1.drawio) · [Architecture de la V1](README.md) ·
[Choix de conception du MCD illustrés](senzio-mcd-choix-de-conception.md)

[![MCD de Senzio avec les champs, les clés et les cardinalités des huit entités](mcd-v1.png)](mcd-v1.png)

## Les huit entités

| Entité | À quoi elle sert | Données principales |
| --- | --- | --- |
| **Utilisateur** | Identifier une personne, afficher son profil et gérer son accès à Senzio. | Prénom et nom Entra, nom affiché facultatif, e-mail, photo de profil facultative, identité Entra, rôle d’application, état du compte et type de profil éventuel. |
| **Conversation** | Garder un historique commun à deux personnes ou à un groupe. | Type, créateur, titre de groupe ou paire privée, dates de création et d’archivage. |
| **Adhésion** | Donner les droits sur un groupe et conserver les périodes d’appartenance. | Membre, groupe, rôle, dates d’entrée et de sortie. |
| **Suivi de conversation** | Mémoriser les messages lus et la préférence de notification dans une conversation privée ou de groupe. | Couple utilisateur et conversation, dernier message lu éventuel et notifications actives. |
| **Message** | Conserver ce qui a été envoyé et permettre une réponse dans la conversation. | Auteur, conversation, texte éventuel, message auquel il répond, identifiant d’envoi client, date d’envoi. |
| **Réaction** | Savoir qui a ajouté quel emoji à un message. | Message, utilisateur, emoji et date d’ajout. |
| **Fichier** | Relier un objet Cloud Storage à une pièce jointe ou à une photo de profil. | Téléverseur, message éventuel, usage, état, clé de l’objet, nom d’origine, type, taille et dates de téléversement et de validation. |
| **Appel** | Afficher les tentatives et leurs issues dans une conversation privée. | Conversation, initiateur, type audio ou vidéo, dates de lancement, de début et de fin, issue. L’autre membre de la paire est le destinataire. |

## Lire les clés et les cardinalités

Dans les entités, **PK** désigne la clé primaire et **FK** une clé étrangère.
Deux lignes **PK/FK** forment ensemble la clé primaire et chacune référence une
autre entité. Un **?** après le nom d’un champ indique que ce champ peut valoir
`NULL` dans PostgreSQL selon le type ou l’état de l’enregistrement. Par exemple,
`sortie_le` reste à `NULL` tant que l’adhésion est active. Dans une conversation,
`titre` est obligatoire pour un groupe et les deux identifiants de participants
sont obligatoires pour une conversation privée.

| Lien | Cardinalités |
| --- | --- |
| **Utilisateur et conversation** | Chaque conversation a **1** créateur. Une conversation privée réunit **exactement 2** utilisateurs distincts. Un utilisateur peut créer **0 à N** conversations et figurer dans **0 à N** paires privées. |
| **Adhésion** | Chaque adhésion porte sur **1** utilisateur et **1** groupe. Un utilisateur a **0 à N** adhésions. Un groupe actif en a **au moins 1** active, celle de son propriétaire. |
| **Suivi de conversation** | Chaque suivi relie **1** utilisateur à **1** conversation. Chacun peut avoir **0 à N** suivis. Chaque suivi pointe vers **0 ou 1** message lu. Un message peut servir de repère à **0 à N** suivis. |
| **Message et réponse** | Un message a **1** auteur et **1** conversation. Chaque auteur ou conversation peut avoir **0 à N** messages. Un message peut répondre à **0 ou 1** message et recevoir **0 à N** réponses. |
| **Réaction** | Chaque réaction lie **1** message et **1** utilisateur. Un message et un utilisateur peuvent être associés à **0 à N** réactions. |
| **Fichier et avatar** | Un fichier a **1** téléverseur. Un utilisateur téléverse **0 à N** fichiers. Un message contient **0 à N** pièces jointes et un fichier appartient à **0 ou 1** message. Un utilisateur utilise **0 ou 1** avatar et un fichier sert d’avatar à **0 ou 1** utilisateur. |
| **Appel** | Un appel a **1** initiateur et **1** conversation privée. Chaque initiateur et chaque conversation privée peuvent être associés à **0 à N** appels. |

## Règles à appliquer dans PostgreSQL et dans l’API

- **Identité.** Le couple `(entra_tenant_id, entra_object_id)` est unique. Le compte est actif ou suspendu. Le rôle sur la plateforme est membre ou administrateur. Le type de profil est une information d’affichage, par exemple étudiant ou enseignant.
- **Conversations.** Le type `privee` exige une paire ordonnée d’utilisateurs distincts, unique même après archivage. Le type `groupe` exige un titre. Une contrainte d’unicité partielle garantit une seule adhésion ouverte par utilisateur et groupe. Les rôles de groupe sont propriétaire, admin et membre. Le groupe actif conserve exactement un propriétaire actif. Les transferts et les départs verrouillent le groupe dans la transaction.
- **Accès et lecture.** La paire privée ou l’adhésion active donne accès à la conversation. Dans un groupe, l’historique visible commence à la dernière entrée, pièces jointes comprises. Un suivi est unique par utilisateur et conversation. Son repère de lecture appartient à la même conversation et avance seulement vers un message plus récent.
- **Messages.** Un message publié contient du texte ou une pièce jointe validée. Il peut répondre à un message antérieur visible dans la même conversation. Des clés étrangères composites avec `conversation_id` garantissent le même salon pour les réponses et le repère de lecture. Un message retiré dans les données historiques conserve sa position et ses fichiers restent inaccessibles via de nouveaux liens. Le couple `(auteur_id, id_envoi_client)` rend les renvois idempotents.
- **Interactions.** Une personne peut ajouter plusieurs emojis différents sur un message. Le triplet `(message_id, utilisateur_id, emoji)` est unique.
- **Fichiers.** La clé d’objet est unique. L’usage est `avatar` ou `piece_jointe` et l’état est en attente, validé, refusé ou retiré. Une pièce jointe est rattachée après validation à un message de son téléverseur. L’avatar courant est un fichier validé de type `avatar`, téléversé par le propriétaire du profil. Il est visible aux utilisateurs authentifiés de Senzio. L’API vérifie les droits avant de signer une URL courte pour une pièce jointe ou un avatar courant.
- **Appels.** L’initiateur appartient à la paire privée. Le début est renseigné quand l’appel est décroché et l’issue à la clôture. Les issues prévues sont abouti, refusé, manqué, annulé et interrompu. Le partage d’écran, les reconnexions et la présence courante vivent dans l’état temps réel.
