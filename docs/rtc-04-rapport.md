# RTC-04 · Qualité réseau des appels WebRTC

Pendant un appel audio ou vidéo à deux, le dialogue affiche « Qualité réseau » à côté de la durée. Ouvre l’indicateur pour consulter la latence aller-retour, le jitter, la perte de paquets et le débit total. [Ticket #21](https://github.com/Bipergie/SenzioBySegFault/issues/21) · [Signalisation RTC-02](rtc-02-rapport.md)

~~~mermaid
flowchart LR
    P["Connexion WebRTC de l’appel"] --> S["getStats()"]
    S --> M["RTT, jitter, pertes"]
    S --> D["Débit entrant + sortant"]
    M --> Q["Plus mauvais niveau mesuré"]
    Q --> I["Indicateur Preact<br/>Bonne, Moyenne, Faible ou Indisponible"]
    M --> F["Détail des mesures"]
    D --> F
    I --- F
~~~

## Mesures et seuils

| Mesure | Calcul | Bonne | Moyenne | Faible |
| --- | --- | --- | --- | --- |
| RTT | RTT de la paire ICE sélectionnée ou, à défaut, RTT indiqué par les rapports RTP distants. | < 150 ms | 150 à < 300 ms | ≥ 300 ms |
| Jitter | Valeur maximale signalée pour les flux RTP entrants ou, à défaut, valeur maximale mesurée par le destinataire des flux sortants. | < 30 ms | 30 à < 60 ms | ≥ 60 ms |
| Perte de paquets | Paquets perdus ÷ (reçus + perdus), à partir des variations de compteurs cumulées sur les flux entrants. À défaut, fraction perdue maximale rapportée par le destinataire des flux sortants. | < 2 % | 2 à < 5 % | ≥ 5 % |
| Débit total | Somme des débits RTP entrants et sortants, calculés par flux à partir des différences d’octets et d’horodatage. | — | — | — |

Le niveau affiché correspond à la moins bonne des mesures disponibles parmi le RTT, le jitter et les pertes. Le débit figure dans le détail, car sa valeur dépend des médias actifs, du codec et de la coupure du micro ou de la caméra. Les seuils sont des réglages de l’indicateur Senzio. [Référence W3C des statistiques WebRTC](https://www.w3.org/TR/webrtc-stats/)

## Collecte et données manquantes

La collecte réutilise la connexion de RTC-02. Elle démarre lorsque l’appel est actif et programme la lecture suivante deux secondes après la précédente. Le débit et les pertes calculées à partir des compteurs locaux demandent deux relevés comparables. Une valeur manquante s’affiche comme « Indisponible ». Une perte mesurée à 0 % s’affiche comme telle. Si le RTT, le jitter et les pertes sont tous indisponibles, l’indicateur affiche aussi ce niveau. Un échec de lecture efface le relevé précédent et la collecte reprend au prochain passage. Pendant l’appel, le navigateur envoie au plus un relevé toutes les dix secondes. Le backend l’enregistre en PostgreSQL pour les agrégats Prometheus. Lorsque la paire ICE n’est pas disponible, le trajet reste indéterminé.

Le raccrochage et les autres fins d’appel annulent le minuteur. Si une lecture est encore en cours, son résultat est ignoré.

## Vérification

Les essais locaux avec deux sessions Chromium et des périphériques factices ont confirmé l’affichage des quatre mesures en audio et en vidéo. Ils ont aussi confirmé l’arrêt de la collecte au raccrochage et à la fermeture de l’onglet distant.

Depuis la racine du dépôt, lance les tests frontend et la compilation.

~~~sh
npm --prefix apps/frontend test
npm --prefix apps/frontend run build
~~~

Dans deux sessions navigateur, démarre un appel depuis une conversation privée. Vérifie que l’indicateur apparaît après connexion. Active les périphériques des deux côtés, ouvre le détail et attends deux relevés. Vérifie les mesures et leurs unités, puis raccroche et vérifie que l’indicateur disparaît des deux côtés. Relance un appel et ferme l’onglet distant pour vérifier le même comportement après une interruption.
