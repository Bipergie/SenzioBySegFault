# RTC-02 · Signalisation des appels WebRTC à deux

Le ticket RTC-02 raccorde les appels audio et vidéo de la messagerie Preact à WebRTC. Socket.IO transmet l’invitation, la réponse, les candidats ICE et la fin d’appel sur la connexion déjà authentifiée par Microsoft Entra. Les navigateurs échangent les médias via WebRTC, en direct ou via coturn. [Ticket #19](https://github.com/Bipergie/SenzioBySegFault/issues/19) · [PR #95 vers dev](https://github.com/Bipergie/SenzioBySegFault/pull/95)

## Parcours d’appel

Depuis une conversation privée, l’appelant ouvre la préparation audio ou vidéo et choisit ses périphériques. Le destinataire reçoit l’invitation dans la messagerie, même si la conversation est fermée à l’écran. Chaque navigateur demande ses propres identifiants STUN/TURN avant de créer sa connexion WebRTC.

~~~mermaid
sequenceDiagram
    participant A as Navigateur appelant
    participant S as Backend Senzio
    participant B as Navigateur destinataire

    A->>S: GET /api/v1/calls/turn-credentials
    S-->>A: URI STUN/TURN et identifiants temporaires
    A->>S: call_offer
    Note over S: Vérifie la conversation privée et les deux comptes
    S->>B: call_offer
    Note over B: Le destinataire accepte
    B->>S: GET /api/v1/calls/turn-credentials
    S-->>B: URI STUN/TURN et identifiants temporaires
    B->>S: call_answer
    S->>A: call_answer
    A->>S: ice_candidate
    S->>B: ice_candidate
    B->>S: ice_candidate
    S->>A: ice_candidate
    Note over A,B: Audio et vidéo via WebRTC, en direct ou via coturn
    A->>S: hangup
    S->>B: hangup
    Note over A,B: Fermeture de WebRTC et arrêt des pistes locales
~~~

L’appelant peut envoyer des candidats ICE dès que le serveur acquitte l’offre. Le destinataire peut en envoyer dès l’accusé de sa réponse. Chaque navigateur met de côté les candidats reçus avant d’avoir appliqué la description distante. [Contrat Socket.IO](API/senzio-socketio.md#appels-webrtc-à-deux-rtc-02)

## Ajouts et raisons

| Ajout | Raison |
| --- | --- |
| [Contrôle d’accès et signalisation dans Appels et QoS](../apps/backend/src/modules/calls/signaling.ts) | Le serveur déduit le destinataire de la paire privée et vérifie que les deux comptes sont actifs. À chaque événement, il relit les droits et contrôle le socket émetteur. Seules les deux connexions sélectionnées participent à la signalisation. |
| Invitation envoyée à l’onglet destinataire le plus récemment connecté | Une seule connexion négocie pour chaque participant. Chaque utilisateur peut avoir un appel ou une invitation à la fois, ce qui empêche deux négociations concurrentes pour un même compte. |
| [Raccordement des écrans d’appel Preact](../apps/frontend/src/calls/use-call-signaling.ts) | Les dialogues existants servent à appeler, accepter, refuser et raccrocher. Le navigateur réutilise les contrôles du micro et de la caméra pendant la négociation et l’appel. |
| Clôture de la tentative dans PostgreSQL | Le raccrochage, le refus, l’annulation, la déconnexion et l’expiration de la sonnerie libèrent l’appel. La sonnerie expire après 45 secondes. Le navigateur ferme la connexion et arrête ses pistes locales. Au démarrage, le backend marque les tentatives encore ouvertes comme interrompues. |

## Disponibilité des identifiants TURN sur dev

La branche `feat/19-signalisation-webrtc` est partie du commit officiel `36ef2be`, qui intègre RTC-01. La route authentifiée `GET /api/v1/calls/turn-credentials` fournit les URI STUN/TURN et des identifiants valables une heure. Quand TURN est désactivé et que la route renvoie `503` avec le code `turn_unavailable`, le navigateur peut essayer un chemin direct. [PR RTC-01 #94](https://github.com/Bipergie/SenzioBySegFault/pull/94) · [Rapport RTC-01](rtc-01-rapport.md)

## Validation

- **Compilation et tests.** Le backend et le frontend compilent. Les 131 tests backend avec PostgreSQL et les tests frontend passent.
- **Autorisations.** Les tests Socket.IO couvrent le refus des événements d’un tiers et d’un autre onglet, ainsi que l’absence de diffusion vers eux. Ils vérifient aussi que la signalisation est réservée aux appels entre les deux participants d’une conversation privée active. [Tests d’intégration Socket.IO](../apps/backend/test/socket-events.test.ts)
- **Appels et nettoyage.** Deux sessions Chromium avec des périphériques factices ont échangé de l’audio et de la vidéo dans les deux sens, en direct puis avec un relais coturn local forcé. Les essais ont vérifié la fermeture des connexions et l’arrêt des pistes après raccrochage ou fermeture du navigateur distant. Un nouvel appel reste possible après la clôture du précédent.

## Refaire les vérifications

Pour relancer les tests Socket.IO, renseigne `TEST_DATABASE_URL` avec l’URL d’une base PostgreSQL de test puis lance la commande ci-dessous depuis la racine du dépôt.

~~~sh
npm --prefix apps/backend test -- test/socket-events.test.ts
~~~

Pour vérifier le parcours dans l’interface, ouvre deux sessions navigateur avec deux comptes distincts qui partagent une conversation privée. Lance un appel audio ou vidéo, active les périphériques des deux côtés et accepte l’invitation. Vérifie les médias dans les deux sens. Raccroche, puis relance un appel et ferme l’onglet distant. L’autre session doit afficher « Appel interrompu ».
