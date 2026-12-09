# Architecture Senzio - GCP, monolithe modulaire

Schéma de référence : [senzio-gcp-monolithe-modulaire.drawio](senzio-gcp-monolithe-modulaire.drawio)
(à ouvrir avec [draw.io](https://app.diagrams.net/) ou l'extension VS Code *Draw.io Integration*).

## Vue d'ensemble

- **Région** : Paris `europe-west9-a`, VPC `senzio-vpc`, sous-réseau `10.10.0.0/24`.
- **VM A - Application** (`e2-standard-2`, `10.10.0.10`) en Docker Compose :
  Traefik (HTTPS/WSS, ACME) → Nginx (frontend Preact) et backend Node.js (Fastify + Socket.IO),
  Cloud SQL Auth Proxy, Prometheus / Grafana / Loki / Jaeger.
- **VM B - Relais média** (`e2-medium`, `10.10.0.20`) : coturn (STUN/TURN 3478, relais UDP 49160-49259).
- **Services managés** : Cloud SQL PostgreSQL (IP privée), Cloud Storage privé, Artifact Registry,
  Secret Manager, IAP (SSH), IAM.
- **Identité** : Microsoft Entra ID (SSO ISEN, OIDC code + PKCE).
- **CI/CD** : GitHub Actions (Vitest, CodeQL, ClamAV, Trivy, signature cosign) → Artifact Registry,
  Terraform, déploiement Compose via IAP après approbation.
- **DNS** : `segfault.isen.fedyna.fr` → IP APP, `turn.segfault.isen.fedyna.fr` → IP TURN.

## Correspondance avec le monorepo

| Composant de l'architecture        | Dossier                        |
|------------------------------------|--------------------------------|
| Frontend Nginx (Preact + Vite)     | `apps/frontend/`               |
| Backend Node.js monolithe modulaire| `apps/backend/`                |
| Ressources GCP (Terraform)         | `infra/terraform/`             |
| Compose VM A / VM B                | `infra/compose/vm-app`, `vm-turn` |
| GitHub Actions                     | `.github/workflows/`           |
# Architecture de Senzio V1

[Schéma GCP de référence et matrice des flux](senzio-architecture-gcp.drawio) ·
[Architecture et justification des choix techniques](architecture-et-choix-techniques.md)

## Vue de la V1

Senzio propose des profils avec photo, une messagerie privée et de groupe avec
réactions emoji, des pièces jointes et des appels audio ou vidéo à deux. Un seul backend Node.js regroupe les modules métier.
PostgreSQL conserve l’historique et Cloud Storage sert les fichiers.

[![Architecture GCP de Senzio exportée depuis le schéma de référence](illustrations/vue-ensemble.png)](illustrations/vue-ensemble.png)

[Guide visuel du MCD](mcd-v1.md) ·
[Choix de conception du MCD illustrés](senzio-mcd-choix-de-conception.md)

## Composants

| Composant | Rôle dans la V1 |
| --- | --- |
| **VM application** | Traefik termine HTTPS et route le trafic vers Nginx pour le frontend Preact et vers Fastify et Socket.IO pour l’API et le temps réel. Docker Compose lance ces services et le Cloud SQL Auth Proxy. |
| **Microsoft Entra ID** | Le tenant ISEN authentifie l’utilisateur par OIDC avec code et PKCE. MSAL obtient et renouvelle le jeton d’accès destiné à l’API Senzio. |
| **Cloud SQL PostgreSQL** | Une instance privée conserve les comptes, conversations, messages, métadonnées des pièces jointes et l’historique des appels. Le backend y accède via le proxy. |
| **Cloud Storage** | Un bucket privé contient les pièces jointes et les avatars. Une URL signée courte autorise chaque téléchargement. |
| **VM TURN** | coturn fournit STUN et relaie les flux WebRTC lorsque les deux navigateurs ne peuvent pas établir un chemin direct. L’API délivre des identifiants TURN temporaires. |

## Parcours principaux

1. **Connexion.** L’API valide le jeton d’accès Entra et retrouve le profil par `(tid, oid)`. Le navigateur renouvelle son jeton avec MSAL et reconnecte Socket.IO avec un jeton valide à l’échéance. Les modules vérifient les droits sur chaque conversation. [Jetons Entra](https://learn.microsoft.com/en-us/entra/identity-platform/access-tokens) · [Renouvellement par MSAL](https://learn.microsoft.com/en-us/entra/identity-platform/scenario-spa-acquire-token)
2. **Message.** Le backend vérifie l’accès, enregistre le message, puis le diffuse via Socket.IO. Après une coupure, le navigateur recharge l’historique depuis l’API. Un identifiant d’envoi stable empêche les doublons lors d’une relance.
3. **Fichier.** L’API contrôle le droit de publier, la taille et le type du fichier, puis l’envoie au bucket privé. Elle rattache la pièce jointe au message ou sélectionne l’avatar du profil dans une transaction PostgreSQL. Au téléchargement, l’API vérifie l’accès au message ou à l’avatar et renvoie une URL signée. Le navigateur récupère les octets directement auprès de Cloud Storage. [URLs signées](https://docs.cloud.google.com/storage/docs/access-control/signed-urls)
4. **Appel.** Socket.IO transporte les invitations et la signalisation. WebRTC transporte le son et la vidéo. L’état courant reste dans le backend et les navigateurs. PostgreSQL garde la tentative et son issue. Le navigateur remonte aussi les mesures WebRTC au backend. Elles sont enregistrées dans PostgreSQL et exposées à Prometheus pour Grafana. Au redémarrage du backend, les appels encore ouverts sont clôturés comme interrompus.

## Exploitation

Le déploiement repose sur une VM application, une VM TURN et les deux services de stockage
managés. Les journaux applicatifs, les sondes de santé et les sauvegardes Cloud SQL
avec restauration à un instant donné couvrent les besoins de départ. Les modules
communiquent par leurs interfaces publiques dans le même processus.

Le dépôt fournit les configurations Compose des deux VM, le provisionnement Terraform et les workflows de livraison.
[Infrastructure](../../infra/README.md) · [Modules du backend](../../apps/backend/src/modules/README.md)
