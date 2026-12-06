# RTC-01 · STUN et relais TURN

[Ticket #18](https://github.com/Bipergie/SenzioBySegFault/issues/18) · Branche `feat/18-stun-turn`, revue sur `dev` au commit `9729755`.

## Comment passe un appel

STUN indique à chaque navigateur l’adresse et le port vus depuis Internet. WebRTC peut alors essayer un chemin direct. Si les réseaux bloquent ce chemin, coturn fournit un relais pour l’audio, la vidéo et le partage d’écran.

```mermaid
flowchart LR
    A["Navigateur A"] <-->|"Média si le chemin direct fonctionne"| B["Navigateur B"]
    A <-->|"Média si WebRTC a besoin d’un relais"| T["coturn · VM TURN"]
    T <--> B
```

Le navigateur connecté demande ses identifiants à l’API Senzio. Le backend dérive un pseudonyme TURN en HMAC-SHA256 pour appliquer le quota par utilisateur. Il signe ensuite `expiration Unix:pseudonyme TURN` au format HMAC-SHA1 attendu par coturn. coturn vérifie cette signature et l’expiration lors de l’allocation. Le navigateur reçoit les URI STUN/TURN et un mot de passe temporaire. Le backend et coturn lisent la même version du secret dans Secret Manager. [Format d’authentification coturn](https://github.com/coturn/coturn/blob/4.19.2/README.turnserver)

```mermaid
sequenceDiagram
    participant N as Navigateur
    participant A as API Senzio · VM APP
    participant T as coturn · VM TURN
    N->>A: GET /api/v1/calls/turn-credentials avec jeton Entra
    A-->>N: URI STUN/TURN et identifiants valables une heure
    N->>T: Demande de relais avec les identifiants
    T-->>N: Adresse de relais si signature et expiration valides
```

## Ajouts et raisons

| Ajout | Pourquoi |
| --- | --- |
| [Générateur dans le module Appels et QoS](../apps/backend/src/modules/calls/turn-credentials.ts) et [route REST authentifiée](../apps/backend/openapi/openapi.yaml) | Le contrôle Entra existant protège la route. Le HMAC-SHA1 encodé en Base64 suit le format attendu par coturn. La durée d’une heure limite la réutilisation des identifiants, et `Cache-Control: no-store` empêche la mise en cache de la réponse. |
| [Configuration de la VM TURN](../infra/compose/vm-turn/docker-compose.yml) | coturn écoute sur l’IP privée de la VM et annonce son IP publique. Le port 3478 accepte STUN/TURN sur UDP et TCP. Les allocations renvoient un port UDP de la plage 49160–49259 prévue par Terraform. Les métriques écoutent sur l’IP privée au port 9641. |
| Quotas et restrictions du relais | Le plafond de 8 allocations simultanées par utilisateur limite l’occupation de la plage par un seul compte. Le plafond global est de 100, soit le nombre de ports de relais configurés. Les plages privées et link-local, dont celle des métadonnées GCE, sont bloquées comme destinations du relais. |
| [Sonde de livraison](../.github/scripts/probe-turn.py) | Elle utilise le générateur du backend en service et vérifie le DNS, STUN, puis une allocation TURN sur chacun des deux transports. Le pipeline valide aussi l’IP publique et la plage de ports annoncées avant de confirmer la livraison. |

## Vérifications

- **Backend** · Compilation TypeScript et 128 tests réussis avec PostgreSQL, dont le contrat OpenAPI, les réponses 401, 403 et 503, un vecteur de signature indépendant et la stabilité du pseudonyme associé au quota.
- **Infrastructure** · Les trois configurations Docker Compose sont valides, ainsi que les configurations Terraform principale et de bootstrap. Les 10 tests de livraison couvrent notamment le retour à la version précédente si la sonde TURN échoue.
- **coturn** · Dans un réseau Docker isolé, l’image épinglée a répondu à STUN et exposé ses métriques. Les identifiants émis par la route Fastify ont permis de relayer des datagrammes aller-retour sur UDP et TCP. coturn a refusé les demandes anonymes, mal signées et expirées.

## Mise en production

Le déploiement a été vérifié localement. La mise en service sur GCP passe par la promotion du changement de `dev` vers `main` et l’approbation du job `production`. Le workflow déploie les deux VM avec la version `TURN_SECRET_VERSION` et contrôle le domaine public `turn.<domaine>` depuis le runner. [Procédure de livraison GCP](../infra/LIVRAISON.md)
