# Modèle de données de Senzio

*Choix de conception du MCD V1*

Le modèle conceptuel de données (MCD) relie huit entités dans PostgreSQL. Leurs cardinalités indiquent combien de personnes, de messages ou de fichiers peuvent être associés à une conversation.

## Profils et accès aux conversations

| Entité | Rôle et données principales |
| --- | --- |
| **Utilisateur** | Associe une identité Entra stable au profil Senzio. Le profil contient le prénom et le nom Entra, le nom affiché facultatif, l’e-mail et la photo. Le rôle et l’état du compte servent à gérer l’accès. |
| **Conversation** | Regroupe les échanges. Une conversation privée lie exactement deux personnes distinctes. Un groupe a un titre et des adhésions. |
| **Adhésion** | Relie un membre à un groupe, avec un rôle et des dates d’entrée et de sortie. Un groupe actif conserve un propriétaire actif. |
| **Suivi de conversation** | Mémorise le dernier message lu et la préférence de notification. Il existe au plus un suivi par utilisateur et conversation. |

### Le retour dans un groupe

![Bob entre lundi, quitte le groupe mercredi et revient vendredi. Après ce retour, il a accès à l’historique à partir de vendredi.](illustrations/mcd-readhesion.png)

*Après sa réadhésion, Bob voit les messages et fichiers publiés à partir de sa dernière entrée.*

Pour une conversation privée, la paire suffit à vérifier l’accès. Senzio ordonne les deux identifiants pour que la même paire désigne toujours la même conversation.

L’adhésion détermine quels messages Bob peut voir. Le suivi indique jusqu’où il les a lus. Il peut avancer pendant que l’adhésion reste ouverte.

## Messages et interactions

Un message appartient à une seule conversation et a un seul auteur. La conversation peut être vide à sa création et contenir ensuite autant de messages que nécessaire.

| Entité | Rôle et données principales |
| --- | --- |
| **Message** | Conserve un texte, une référence de réponse éventuelle, un identifiant d’envoi et la date d’envoi. Un message publié peut se composer uniquement d’une pièce jointe validée. |
| **Réaction** | Associe un emoji à un message et à la personne qui l’a ajouté. Un message peut recevoir plusieurs réactions et une même personne peut ajouter plusieurs emojis différents. |

### Réponses et réactions

Le triplet message, utilisateur et emoji est unique. Bob peut ajouter un pouce levé et une célébration sur le même message, une fois chacun.

Après une coupure, le navigateur réutilise le même identifiant d’envoi. Son unicité par auteur empêche de publier un doublon.

Une réponse et un repère de lecture désignent chacun un message de leur propre conversation. Le repère avance même quand deux appareils signalent des positions différentes.

## Fichiers et appels

| Entité | Rôle et données principales |
| --- | --- |
| **Fichier** | Conserve la clé Cloud Storage, le nom, le type, la taille, le téléverseur et l’état de validation. Un message peut avoir plusieurs pièces jointes. Un profil peut utiliser un fichier validé comme avatar courant. |
| **Appel** | Conserve une tentative dans une conversation privée, avec son initiateur, le type audio ou vidéo, les heures et l’issue. Le second membre de la paire est le destinataire. |

### Télécharger une pièce jointe

![Le navigateur de Bob demande un fichier à l’API. L’API vérifie les droits et la référence dans PostgreSQL puis fournit une URL signée. Le navigateur télécharge directement depuis Cloud Storage.](illustrations/mcd-telechargement.png)

*L’API autorise le téléchargement. Le navigateur reçoit le fichier directement de Cloud Storage.*

La clé d’objet permet de retrouver le fichier et le lien au message détermine ses droits d’accès. Pour une photo de profil, l’API vérifie que le fichier est l’avatar courant. La V1 rend les photos visibles aux utilisateurs authentifiés.

### Afficher un appel manqué

![Alice appelle Bob à 14 h. Bob laisse sonner. La tentative est inscrite dans l’historique comme appel manqué.](illustrations/mcd-appel-manque.png)

*Une tentative manquée a une issue en base. L’heure de début reste vide.*

Le partage d’écran et l’état courant de l’appel servent au temps réel. WebRTC transporte le média pendant l’appel et PostgreSQL conserve la tentative et son résultat.

Le [schéma éditable du MCD V1](senzio-v1.drawio) présente les champs, leurs types et les cardinalités. [Aperçu du schéma](mcd-v1.png)
