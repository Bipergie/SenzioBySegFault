# Architecture et choix techniques de Senzio

Senzio est une messagerie pour l’ISEN avec des conversations privées ou de groupe, des pièces jointes et des appels audio ou vidéo à deux. L’architecture retenue regroupe les fonctions métier dans **un backend Node.js déployé comme monolithe modulaire**. Une VM héberge l’application, une seconde héberge le relais média, et Google Cloud fournit le stockage des données et des fichiers.

## 1. Architecture retenue

[![Schéma GCP de référence avec les acteurs, le VPC, les VM application et TURN, les services managés et leurs flux](illustrations/vue-ensemble.png)](illustrations/vue-ensemble.png)

*Vue exportée du schéma de référence. Le fichier d’origine, intitulé SenzioISEN, contient la matrice des flux F01 à F21 et leurs contrôles d’accès. [Ouvrir le Draw.io complet](senzio-architecture-gcp.drawio)*

### Hébergement sur Google Cloud

Les deux VM se trouvent dans la zone `europe-west9-a` à Paris, dans le VPC `senzio-vpc` et le sous-réseau `10.10.0.0/24`. Elles exécutent chacune une configuration Docker Compose.

| Composant | Rôle et emplacement |
| --- | --- |
| **VM A · Application** | `e2-standard-2`, IP privée `10.10.0.10`. Traefik reçoit le trafic web sur l’IP publique APP et le répartit entre Nginx, qui sert le frontend Preact, et Node.js, qui traite l’API et les événements. La VM héberge aussi le Cloud SQL Auth Proxy et l’observabilité. Le worker Python QoS s’active à la demande. |
| **VM B · Relais média** | `e2-medium`, IP privée `10.10.0.20`. coturn reçoit STUN/TURN sur l’IP publique TURN et relaie les médias WebRTC lorsque la connexion directe échoue. |
| **Cloud SQL PostgreSQL** | Instance sur IP privée accessible depuis le VPC via Private Services Access. Elle conserve les données métier. La cible prévoit des sauvegardes et la restauration à un instant donné. |
| **Cloud Storage** | Deux buckets privés distincts pour les fichiers partagés et l’état Terraform. PostgreSQL conserve les métadonnées des pièces jointes et des avatars. |
| **Services de livraison et d’accès** | Artifact Registry héberge les images OCI. Secret Manager fournit les secrets applicatifs et TURN. IAM attribue les droits GCP, et IAP avec OS Login contrôle l’accès SSH aux deux VM. |

Le DNS dirige `segfault.isen.fedyna.fr` et le nom de staging vers l’IP APP, et `turn.segfault.isen.fedyna.fr` vers l’IP TURN (F18). Le public accède à l’interface et à l’API par HTTPS ou WSS sur le port 443. Traefik utilise le port 80 pour la redirection HTTPS et le challenge ACME. Nginx et le backend reçoivent le trafic depuis Traefik sur le réseau Compose (F02–F04).

### Organisation du backend

[![Extrait du Draw.io montrant les points d’entrée et les cinq modules dans un seul processus Node.js](illustrations/modules-backend.png)](illustrations/modules-backend.png)

Fastify et Socket.IO valident le jeton d’accès et construisent le contexte utilisateur. Les cinq modules s’appellent dans le même processus via leurs interfaces TypeScript, exposées dans leurs fichiers `index.ts`. Chaque module pilote ses données persistées via son dépôt SQL. Le socle partagé fournit la connexion PostgreSQL, le stockage d’objets, les métriques et les journaux. [Modules du backend](../../apps/backend/src/modules/README.md)

| Module | Responsabilité |
| --- | --- |
| **Salons et messages** | Conversations, membres, messages et historique. |
| **Identité et accès** | Profils ISEN et rôles dans Senzio. |
| **Fichiers** | Autorisations, métadonnées et accès au bucket privé. |
| **Temps réel** | Présence et diffusion des événements via Socket.IO. |
| **Appels et QoS** | Invitations, signalisation WebRTC et délivrance des identifiants TURN. |

### Parcours de bout en bout

**Connexion.** Le navigateur utilise le SSO du tenant ISEN dans Microsoft Entra ID via OpenID Connect, avec code d’autorisation et PKCE (F01). L’API valide la signature, l’émetteur, l’audience et l’expiration du jeton d’accès avant d’appliquer les droits sur la conversation ou le fichier. Les administrateurs de Senzio passent aussi par l’interface web et les contrôles de rôle côté API. [Flux d’autorisation Entra](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow)

**Message.** Le module Salons et messages vérifie que l’utilisateur a accès à la conversation, puis enregistre le message. Le module Temps réel diffuse l’événement aux membres connectés. Dans la conception de la V1, le client recharge l’historique via l’API après une coupure et utilise un identifiant stable pour éviter les doublons lors d’un renvoi. [Modèle de données de la V1](mcd-v1.md)

**Fichier.** Le module Fichiers vérifie les droits auprès de Salons et messages (F09), contrôle le type et la taille du fichier, puis envoie les octets au bucket privé (F10). La conception de la V1 prévoit qu’au téléchargement l’API vérifie l’accès au message ou à l’avatar, puis remet au navigateur une URL signée de courte durée. [Parcours de la V1](README.md#parcours-principaux)

**Accès SQL.** Les dépôts du backend se connectent au proxy sur le réseau Compose, en TCP 5432 (F05). Le proxy utilise l’identité de la VM APP et établit un tunnel TLS vers Cloud SQL sur TCP 3307. Il appelle également l’API Cloud SQL en HTTPS sur 443 (F06). [Cloud SQL Auth Proxy](https://docs.cloud.google.com/sql/docs/postgres/sql-proxy)

**Appel.** Socket.IO transmet les invitations et la signalisation via la VM APP. WebRTC envoie l’audio, la vidéo et le partage d’écran directement entre navigateurs quand le réseau le permet. En cas de relais, les navigateurs contactent coturn via le port STUN/TURN 3478 en TCP ou UDP. La plage UDP 49160–49259 sert aux flux relayés (F07–F08). Le backend délivre des identifiants TURN temporaires à partir d’un secret HMAC. [Connexions WebRTC](https://webrtc.org/getting-started/peer-connections)

![Signalisation par le backend et trajet média direct ou relayé pour un appel entre deux navigateurs](illustrations/appels-webrtc.png)

### Livraison et exploitation

![GitHub Actions valide et construit les images, cosign les signe, Artifact Registry les héberge et les VM les déploient via Compose](illustrations/chaine-livraison.png)

| Flux du schéma | Fonctionnement prévu |
| --- | --- |
| **F13–F14 · Images** | GitHub Actions exécute Vitest, CodeQL, ClamAV et Trivy dans la chaîne cible, puis construit et signe les images avec cosign. Le registre les rend disponibles aux VM, qui les récupèrent par digest. |
| **F15–F16 · Déploiement** | GitHub Actions obtient des droits GCP temporaires via la fédération d’identité. Terraform provisionne les ressources via les API GCP. Après approbation, le workflow déploie les conteneurs Compose sur les VM à travers les tunnels SSH IAP. |
| **F17 · Secrets** | Les VM APP et TURN utilisent des identités distinctes. Chacune lit uniquement les secrets qui lui sont attribués dans Secret Manager, dont le secret HMAC commun au backend et à coturn. |
| **F11–F12 · Supervision** | Prometheus collecte les métriques du backend sur le réseau Compose et celles de coturn sur l’IP privée de la VM TURN, sur le port 9641. Loki centralise les journaux. Jaeger reçoit les traces HTTP et PostgreSQL du backend via OTLP sur le réseau privé et les rend consultables dans Grafana. |
| **F19–F20 · Accès d’exploitation** | Les opérations habilitées suivent les workflows, ouvrent Grafana via un tunnel privé et interviennent sur les VM via IAP et OS Login. Les accès humains et ceux de la CI ont des habilitations distinctes. |

[Digests des images dans Artifact Registry](https://docs.cloud.google.com/artifact-registry/docs/container-concepts) · [Fédération d’identité GCP](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines) · [Tunnels IAP](https://docs.cloud.google.com/iap/docs/using-tcp-forwarding)

### État du dépôt

Le dépôt fournit le socle Node.js, les configurations Compose des deux VM et une CI de validation. Terraform déclare le VPC et le sous-réseau. Le provisionnement complet et le déploiement de production décrits ci-dessus correspondent à la cible. [Infrastructure du dépôt](../../infra/README.md)

## 2. Justification des choix

### Pourquoi un monolithe modulaire

Les fonctions de Senzio se recoupent. Les droits d’une conversation s’appliquent à ses messages et à ses pièces jointes, et un message enregistré doit être diffusé aux membres connectés. Des interfaces internes explicites permettent de garder ces règles dans leurs modules tout en livrant les changements ensemble. Une même transaction PostgreSQL peut couvrir plusieurs écritures lorsque les modules y participent via leurs interfaces.

| Approche | Compromis pour Senzio |
| --- | --- |
| **Monolithe classique** | Un backend à exploiter. Des frontières métier peu explicites compliqueraient l’évolution des règles communes aux salons, aux fichiers et à l’identité. |
| **Monolithe modulaire retenu** | Un seul processus et un seul déploiement pour le backend. Les appels entre modules restent en mémoire et les interfaces permettent de tester leurs responsabilités séparément. La séparation dépend du respect des interfaces et de la propriété des données. |
| **Microservices** | Un déploiement et une capacité ajustables par service, avec des appels réseau et davantage de coordination pour les versions, les données et la supervision. |

Une mise à jour d’un module entraîne un redéploiement du backend complet. Une panne de la VM APP peut interrompre l’API et le temps réel. Le relais coturn dispose de sa propre VM parce que sa charge dépend surtout du débit et du nombre d’appels relayés. On peut ainsi tester sa saturation et ajuster sa capacité indépendamment du backend. [Compromis des microservices](https://learn.microsoft.com/en-us/azure/architecture/guide/architecture-styles/microservices)

### Pourquoi ces technologies

| Besoin | Technologies retenues | Raisonnement |
| --- | --- | --- |
| **Interface web** | Preact, Vite, Nginx | Preact organise l’interface en composants. Vite produit les fichiers statiques et Nginx les sert séparément du cycle de vie du processus Node.js. |
| **API et temps réel** | Node.js, TypeScript, Fastify, Socket.IO | TypeScript rend explicites les contrats des modules. Fastify structure les routes REST, et Socket.IO porte la présence, les messages diffusés et la signalisation. L’historique est conservé dans PostgreSQL pour permettre le rattrapage après une coupure. [Livraison des événements Socket.IO](https://socket.io/docs/v4/delivery-guarantees/) |
| **Audio et vidéo** | WebRTC, coturn | WebRTC utilise les capacités média du navigateur. STUN aide les pairs à se joindre, et TURN les relaie si nécessaire, avec des ressources dimensionnées à part. |
| **Authentification** | Microsoft Entra ID, OIDC, PKCE | Les utilisateurs se connectent avec leur compte ISEN. PKCE protège l’échange du code d’autorisation, et le backend applique les droits propres à Senzio. |
| **Hébergement** | Compute Engine, VPC, Docker Compose, Traefik | Les deux VM isolent la charge web et la charge média. Compose décrit chaque ensemble de conteneurs. Traefik centralise le routage HTTPS et WSS et la gestion des certificats TLS. |
| **Données métier** | Cloud SQL PostgreSQL, Cloud SQL Auth Proxy | Le modèle relationnel convient aux conversations, adhésions, messages et appels. Cloud SQL fournit les sauvegardes managées et le proxy sécurise la connexion privée. |
| **Fichiers** | Cloud Storage | Le stockage d’objets prend en charge les volumes des fichiers. Le modèle relationnel reste centré sur les métadonnées et les relations métier. |
| **Accès et secrets** | IAM, IAP, OS Login, Secret Manager | Les habilitations sont attribuées par identité. L’accès SSH s’effectue par tunnel et les secrets sont centralisés hors des images et du dépôt. |
| **Livraison** | Terraform, GitHub Actions, Artifact Registry, cosign | L’infrastructure et la chaîne de livraison sont versionnées. La signature permet de vérifier la provenance de l’image, et le digest fixe précisément la version qui sera déployée. |
| **Observabilité** | Prometheus, Grafana, Loki, Jaeger, worker Python QoS | Les métriques, journaux et traces aident à distinguer un incident web d’une saturation TURN. Le worker traite les mesures de qualité des appels à la demande. |

Le schéma prévoit aussi **MinIO** pour le développement local, **LocalTunnel** pour les démonstrations à la demande et un **staging isolé** pour les essais avec Playwright, k6 et ZAP. **LiveKit** est indiqué comme extension pour les appels de groupe.
