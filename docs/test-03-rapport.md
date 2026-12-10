# TEST-03 · Montée en charge de Senzio

Campagne du **10 décembre 2026**, heures de Paris, depuis un poste Linux x86-64. La branche de travail part de `dev` à `baae288`. La VM APP `e2-standard-2` et la VM TURN `e2-medium` tournent dans `europe-west9-a`. Le digest backend déployé `sha256:74030c7e07dc03ce08b4c6b1f4210d08941fec99825e16a71dbe19f4746bb325` correspond à `main` à `d230bc3` dans Artifact Registry. Le relais utilise coturn 4.19.2. [Ticket #34](https://github.com/Bipergie/SenzioBySegFault/issues/34) · [Guide de reproduction](../tests/load/README.md)

## Méthode

- **REST k6 2.4.0** · Débit d’arrivée imposé et alternance entre les lectures de conversations et d’historique. Le scénario vérifie le statut HTTP et la structure JSON. Les percentiles utilisent la durée k6 des réponses réussies, qui couvre l’envoi, l’attente et la réception HTTP. Les 429, les autres erreurs et les itérations que le générateur n’a pas pu lancer sont comptés à part.
- **WebSocket k6** · Connexion Engine.IO v4, connexion au namespace Socket.IO avec un jeton Entra, puis accusés de réception de `join_room` et `typing`. Un client virtuel garde sa session 35 s et répond aux pings Engine.IO. Les mesures partent du générateur et incluent les effets du trajet réseau. Les scénarios n’envoient aucun message persistant. [Protocole Socket.IO](https://socket.io/docs/v4/socket-io-protocol/)
- **TURN UDP avec aioice 0.10.2** · Allocations cumulatives pour des identités temporaires distinctes. Les paliers durent 15 s et cinq nouvelles demandes sont planifiées chaque seconde. Le test vérifie les adresses de relais et l’unicité des ports. En mode média, deux allocations servent de pairs et se renvoient des datagrammes de 160 octets à 50 requêtes d’écho par seconde et par allocation appariée. Le RTT mesure le trajet complet de la requête suivie de son écho. [Configuration coturn](../infra/compose/vm-turn/docker-compose.yml)

Le P95 ou le P99 indique le temps sous lequel se situent respectivement 95 % ou 99 % des échantillons. Les seuils de cette campagne sont de 300/800 ms pour les lectures REST et les ACK, de 500/1 000 ms pour la connexion WebSocket, et de moins de 1 % d’erreurs. Pour TURN média, les seuils sont un P99 inférieur à 500 ms et moins de 1 % de pertes. [Seuils k6](https://grafana.com/docs/k6/latest/using-k6/thresholds/)

## VM APP · Santé HTTP et transport WebSocket

Paliers de 40 s, précédés d’une rampe de 10 s. 1 699 réponses HTTP valides et 187 ouvertures Engine.IO ont été mesurées sur la campagne complète, avec zéro rejet HTTP et zéro itération perdue par k6. Le générateur a terminé 185 sessions sans erreur. Les cellules donnent le nombre d’échantillons du palier et les percentiles en millisecondes.

| Requêtes/s | WebSockets visés | HTTP n | HTTP P95 / P99 | Engine.IO n | Engine.IO P95 / P99 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 5 | 40 | 255,4 / 637,8 | 6 | 502,8 / 519,8 |
| 5 | 15 | 200 | 779,3 / 1 050,9 | 16 | 1 087,0 / 3 304,6 |
| 10 | 30 | 400 | 49,2 / 68,2 | 33 | 180,0 / 264,6 |
| 20 | 60 | 800 | 88,9 / 154,3 | 64 | 285,7 / 318,0 |

Les P95/P99 globaux étaient de 138,9/684,9 ms pour `GET /health` et de 391,4/3 282,4 ms pour Engine.IO. Six seuils de latence ont échoué, surtout au deuxième palier. Le palier le plus chargé est revenu sous les seuils. Prometheus a échantillonné les cibles toutes les 15 s et relevé un CPU APP maximal de 10,4 % en moyenne sur une minute. Cette campagne ne permet pas d’attribuer les pointes à un composant précis. [Export k6](test-03-resultats/app-prod-public.json) · [Agrégats Prometheus](test-03-resultats/production-prometheus.json)

## VM APP · Lectures et Socket.IO authentifiés

La campagne authentifiée a duré de 07 h 28 min 32 s à 07 h 32 min 53 s. Un compte Entra valide a ouvert des sessions dans le même salon de test depuis une seule IP de génération. Le serveur applique une limite de 100 requêtes protégées par minute et par IP. k6 a alterné les deux routes de lecture pendant les paliers de 45 s, après des rampes de 10 s. Les percentiles sont en millisecondes. [Limite REST du backend](../apps/backend/src/app.ts)

| Requêtes/s | Socket.IO visés | HTTP 200 | HTTP 429 | Conversations P95 / P99 | Historique P95 / P99 | Socket.IO P95 / P99 | ACK `join_room` P95 / P99 | ACK `typing` P95 / P99 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 5 | 45 | 0 | 163,2 / 242,4 | 385,6 / 428,3 | 655,0 / 754,2 | 55,8 / 56,8 | 209,3 / 242,4 |
| 1 | 15 | 45 | 0 | 60,4 / 68,9 | 83,8 / 92,3 | 231,0 / 231,0 | 56,3 / 57,7 | 70,4 / 102,4 |
| 2 | 30 | 90 | 0 | 77,0 / 206,4 | 94,8 / 534,3 | 361,9 / 528,8 | 55,3 / 94,9 | 73,4 / 209,8 |
| 4 | 60 | 100 | 80 | 77,0 / 98,4 | 84,0 / 158,2 | 309,0 / 412,6 | 61,5 / 94,6 | 80,4 / 122,8 |

Sur les 420 requêtes des rampes et paliers, 319 ont reçu HTTP 200, 101 HTTP 429 et 0 un autre statut ou une erreur de transport. k6 a connecté 204 sessions Socket.IO et reçu 1 428 ACK valides. Parmi les 201 fins de sessions enregistrées, aucune erreur de connexion n’a été comptée. Aucun ACK n’a échoué et k6 n’a perdu aucune itération.

Les P95/P99 globaux étaient de 79,4/209,7 ms pour les conversations, 115,6/409,6 ms pour l’historique et 360,0/773,4 ms pour l’ouverture Socket.IO authentifiée. Les HTTP `429` font dépasser le seuil d’erreur REST. Au premier palier, les P95 de l’historique, de l’ouverture Engine.IO et de la connexion Socket.IO dépassent également leurs seuils.

Prometheus a observé un maximum de 61 connexions Socket.IO actives, avec une connexion avant et après l’essai. Le compteur HTTP a enregistré les mêmes 101 réponses `429` et aucun `5xx`. Le CPU APP a atteint 15,3 % en moyenne sur une minute, avec un maximum de 17,8 % de mémoire utilisée. Les quatre cibles Prometheus sont restées disponibles et `GET /health` a répondu `200` à la fin de la campagne. Le quota par IP limite la mesure de capacité REST authentifiée avec ce générateur unique. [Export k6 authentifié](test-03-resultats/app-prod-auth.json) · [Agrégats Prometheus](test-03-resultats/production-prometheus.json)

## VM TURN · Capacité du relais

Le premier essai d’admission a retenu **100 allocations simultanées** et a obtenu cinq réponses `486` sur les cinq demandes supplémentaires. Les 100 ports alloués étaient distincts et appartenaient à la plage `49160–49259`. Le P95/P99 des 25 nouvelles allocations du palier 100 était de **99,7/103,2 ms**. Les percentiles d’allocation portent sur les nouvelles allocations réussies du palier. Lorsque le nombre d’échantillons est faible, le P95 et le P99 sont proches du maximum.

| Allocations demandées | Actives | Refus | Nouvelles allocations P95 / P99 (ms) |
| ---: | ---: | ---: | ---: |
| 2 | 2 | 0 | 84,2 / 84,2 |
| 10 | 10 | 0 | 97,1 / 97,1 |
| 25 | 25 | 0 | 99,5 / 99,5 |
| 50 | 50 | 0 | 98,4 / 102,4 |
| 75 | 75 | 0 | 105,8 / 155,5 |
| 100 | 100 | 0 | 99,7 / 103,2 |
| 105 | 100 | 5 × 486 | — |

Une demande émise immédiatement après la fermeture côté client a encore reçu `486`. Prometheus a observé le retour à zéro allocation après l’essai. Le CPU TURN maximal échantillonné était de 0,8 % en moyenne sur une minute pendant le test d’admission. [Export du premier essai](test-03-resultats/turn-prod-capacity.json) · [Agrégats Prometheus](test-03-resultats/production-prometheus.json)

La répétition a confirmé 100 allocations et cinq refus `486`. Au palier 100, le P95/P99 des admissions était de 103,3/108,4 ms. La réallocation après fermeture a réussi en **1,15 s**, après un premier refus `486`. Le maximum CPU TURN sur une minute atteint 60,5 % pendant cette répétition. [Répétition avec mesure de reprise](test-03-resultats/turn-prod-retest.json)

## VM TURN · Trafic média

La sonde de 5 s à deux allocations a reçu 481 échos sur 482, soit 0,21 % de perte, pour un RTT P95/P99 de 329,5/437,1 ms. Sur le premier palier de 15 s de la montée en charge depuis le même générateur, les 1 448 échos sont revenus, mais le P99 a atteint **607,9 ms** pour un P95 de 451,2 ms. Le scénario a donc interrompu les paliers média suivants. La mesure de capacité a continué en mode admission. [Sonde média](test-03-resultats/turn-prod-smoke.json) · [Essai média interrompu](test-03-resultats/turn-prod.json)

Un second essai média a reproduit la montée en charge. La colonne « Échos manquants » compte les réponses non reçues à la fin de la seconde de vidange. Au palier 25, 24 allocations sont appariées.

| Allocations actives | Échos envoyés | Échos manquants | RTT P95 / P99 (ms) |
| ---: | ---: | ---: | ---: |
| 2 | 1 444 | 0 % | 108,1 / 124,8 |
| 10 | 7 240 | 0 % | 114,4 / 133,3 |
| 25 | 17 376 | 0 % | 123,9 / 150,9 |
| 50 | 36 200 | 9,72 % | 720,9 / 1 863,8 |

À 50 allocations et environ 3,09 Mbit/s de charge utile offerte dans les requêtes d’écho, le test s’est arrêté sur les seuils média. La répétition respecte les seuils média jusqu’à 25 allocations. Pendant cet essai média, Prometheus a relevé un CPU TURN maximal de 17,2 % en moyenne sur une minute et un compteur coturn de paquets rejetés stable. Les mesures côté générateur incluent l’accès réseau et la durée de vidange. [Répétition média](test-03-resultats/turn-prod-media-retest.json)

## Banc local · Tests authentifiés et média

Le banc exécute le backend de `dev` avec Node.js 26.13.1, PostgreSQL 17.12, la validation JWT via une clé Entra de test, 16 utilisateurs et un salon de 100 messages. Le plafond REST a été réglé à 10 000 requêtes/minute sur ce banc pour exercer la base et les handlers à plus de 100 requêtes/minute depuis un seul générateur.

| Requêtes/s | WebSockets visés | Conversations P95 / P99 | Historique P95 / P99 | Socket.IO P95 / P99 | ACK `join_room` P95 / P99 | ACK `typing` P95 / P99 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 10 | 21,8 / 22,0 | 18,8 / 19,3 | 6,5 / 6,9 | 2,5 / 2,9 | 9,0 / 9,4 |
| 5 | 25 | 18,3 / 19,1 | 17,1 / 23,8 | 10,0 / 12,8 | 5,5 / 11,7 | 8,0 / 10,2 |
| 10 | 50 | 17,0 / 18,7 | 16,7 / 18,7 | 12,0 / 13,9 | 4,1 / 9,0 | 8,0 / 10,0 |
| 20 | 100 | 17,3 / 18,8 | 18,2 / 23,6 | 15,9 / 20,8 | 5,0 / 6,8 | 12,0 / 15,0 |

La campagne k6 a réussi les seuils avec 1 879 lectures, 345 connexions Socket.IO établies et 2 415 ACK valides. Aucune itération REST n’a été perdue. Au palier de 100 allocations TURN, les 72 100 requêtes d’écho sont revenues avec un P95/P99 de 8,2/10,7 ms. Cinq demandes supplémentaires ont reçu `486`. Une demande immédiate après fermeture a aussi reçu `486`. Sur le contrôle indépendant du quota individuel, huit allocations sur neuf ont été acceptées et la reprise a réussi après 1,01 s. [k6 local](test-03-resultats/app-local-auth.json) · [TURN local](test-03-resultats/turn-local.json) · [Quota individuel local](test-03-resultats/turn-local-user-quota.json)

La vérification TypeScript du backend et les **148 tests Vitest** ont réussi, avec PostgreSQL, dans 18 fichiers. Les 81 tests qui exigent PostgreSQL avaient été ignorés au premier passage sans base configurée.
