# Senzio

Messagerie temps réel pour l’ISEN avec connexion Entra ID, conversations, pièces
jointes et appels WebRTC. [Architecture GCP de la V1](docs/architecture/) ·
[Guide visuel du MCD](docs/architecture/mcd-v1.md)

## Structure du monorepo

```
.
├── apps/
│   ├── frontend/          # Preact + Vite, servi par Nginx
│   └── backend/           # Node.js - Fastify + Socket.IO, monolithe modulaire
│       └── src/modules/   # salons, identité, fichiers, temps réel, appels
├── infra/
│   ├── terraform/         # Ressources GCP (VPC, VM, Cloud SQL, buckets, IAM…)
│   └── compose/
│       ├── vm-app/        # VM A : Traefik, frontend, backend, Cloud SQL Proxy, observabilité
│       └── vm-turn/       # VM B : coturn (relais média)
├── docs/                  # Architecture et documentation
├── docker-compose.yml     # Environnement de dev local (PostgreSQL + MinIO)
└── .github/               # CI, templates d'issues/PR, rulesets de branches
```

## Démarrage rapide

### Installer les outils et les dépendances

Depuis la racine du dépôt, exécuter le script dans un terminal. L’installation utilise Node.js 26 LTS.

```bash
# Ubuntu, Arch Linux ou Ubuntu sous WSL 2
bash docs/environnementLocal/configurationEvtDev.cmd
```

```powershell
# Windows natif
.\docs\environnementLocal\configurationEvtDev.cmd
```

Après une interruption, relancer la même commande. Si plusieurs versions de Node sont installées, suivre les instructions du script pour sélectionner Node 26 dans le terminal de développement et vérifier avec `node --version`.

Docker et Compose sont vérifiés pendant l’installation. Sur Arch Linux, le script peut installer les paquets manquants avec `pacman`. Sur Ubuntu, suivre le [guide Docker Engine](https://docs.docker.com/engine/install/ubuntu/) et installer le plugin Compose. Sous Windows, installer [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/). Pour WSL 2, activer [son intégration pour la distribution utilisée](https://docs.docker.com/desktop/features/wsl/).

Sur Arch Linux, démarrer le moteur local avec `sudo systemctl start docker.service`, puis vérifier l’accès depuis le terminal de développement avec `docker info`. En cas de refus d’accès au socket, suivre la [procédure Docker pour utiliser le moteur depuis son compte](https://docs.docker.com/engine/install/linux-postinstall/#manage-docker-as-a-non-root-user), puis ouvrir une nouvelle session.

### Lancer l’environnement de développement

Pour une base locale à chiffrer pour la première fois, générer une clé avec
`node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.
Renseigner `MESSAGE_ENCRYPTION_KEY` dans `apps/backend/.env` pour npm et dans le `.env`
à la racine pour le profil Compose `app`. Utiliser la même valeur pour les deux modes
s’ils partagent la base. Conserver cette clé hors de Git pour relire les messages et restaurer la base.
Arrêter l’ancien backend avant de migrer une base existante.

Démarrer Docker, puis démarrer les services depuis la racine du dépôt.

```bash
# Services de dev (PostgreSQL + MinIO)
docker compose up -d --build

# Créer ou mettre à jour les tables (voir docs/architecture/schema-postgresql.md)
npm --prefix apps/backend run db:migrate
```

Ouvrir un terminal par application, depuis la racine du dépôt.

```bash
# Backend, http://localhost:3000/health
npm --prefix apps/backend run dev

# Frontend, http://localhost:5173
npm --prefix apps/frontend run dev
```

Pour lancer l’application en conteneurs, utiliser `docker compose --profile app up --build`. Le conteneur backend applique les migrations avant de lancer le serveur. Le profil `app` utilise Node.js 26 pour compiler le frontend et pour compiler et exécuter le backend. La version de Node.js du terminal intervient uniquement pour les commandes npm lancées directement sur le poste.

Le module Fichiers crée le bucket privé MinIO au premier téléversement. Pour un backend lancé avec npm,
reprendre les paramètres MinIO de `apps/backend/.env.example` dans `apps/backend/.env`.
Pour le profil Compose `app`, fournir `AZURE_TENANT_ID` et `AZURE_API_CLIENT_ID` dans le fichier `.env` à la racine.
Si le navigateur accède à MinIO depuis un autre hôte, régler `MINIO_FILES_PUBLIC_ENDPOINT` sur l’URL qu’il peut joindre.

### Réutiliser les données d’une installation locale précédente

Repérer le nom du projet précédent avec `docker compose ls -a` et les noms de ses volumes avec `docker volume ls`. Arrêter le projet précédent pour libérer les ports, en remplaçant `projet-precedent` par son nom.

```bash
docker compose -p projet-precedent --profile app stop
```

Créer `docker-compose.override.yml` à la racine. Remplacer les exemples ci-dessous par les noms des volumes et les identifiants déjà utilisés. PostgreSQL conserve le rôle et la base créés lors de l’initialisation du volume. Dans `DATABASE_URL`, encoder les caractères réservés du mot de passe pour une URL.

```yaml
services:
  postgres:
    environment:
      POSTGRES_USER: role_existant
      POSTGRES_PASSWORD: mot_de_passe_existant
      POSTGRES_DB: base_existante
  backend:
    environment:
      DATABASE_URL: postgres://role_existant:mot_de_passe_existant@postgres:5432/base_existante
      MINIO_ROOT_USER: compte_existant
      MINIO_ROOT_PASSWORD: mot_de_passe_minio_existant
  minio:
    environment:
      MINIO_ROOT_USER: compte_existant
      MINIO_ROOT_PASSWORD: mot_de_passe_minio_existant
volumes:
  pgdata:
    external: true
    name: projet-precedent_pgdata
  miniodata:
    external: true
    name: projet-precedent_miniodata
```

Démarrer ensuite `senzio-dev` avec `docker compose --profile app up -d --build`. Pour une installation neuve, la configuration par défaut crée les volumes `senzio-dev_pgdata` et `senzio-dev_miniodata`.

## Administrer les comptes

Après la première connexion Entra du compte choisi, un opérateur habilité lui attribue
le rôle `administrateur` dans PostgreSQL sur la ligne `utilisateurs` identifiée par
`(entra_tenant_id, entra_object_id)`. Les administrateurs gèrent ensuite les rôles et
les suspensions dans **Paramètres → Administration**.

## Contribuer

Branches, règles de PR et conventions : voir [CONTRIBUTING.md](CONTRIBUTING.md).

Les tests de bout en bout de la messagerie s’exécutent avec Playwright, Vite et PostgreSQL.
Les commandes, les scénarios et les résultats figurent dans le [rapport TEST-02](docs/test-02-rapport.md).

Les scénarios de montée en charge k6 et coturn sont décrits dans le [guide TEST-03](tests/load/README.md).
Les mesures sur les VM GCP et sur le banc local figurent dans le [rapport TEST-03](docs/test-03-rapport.md).
