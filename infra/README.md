# Infrastructure de Senzio

[Schéma GCP et matrice des flux](../docs/architecture/senzio-architecture-gcp.drawio) · [Choix techniques](../docs/architecture/architecture-et-choix-techniques.md)

## Où intervient Terraform ?

Terraform lit les fichiers `.tf` et appelle les API Google Cloud pour créer ou modifier les ressources décrites. Le **provider Google** traduit une déclaration comme `google_compute_instance` en appels à Compute Engine. L’**état** associe les ressources du code aux ressources réelles. Au prochain `plan`, Terraform se sert de cet état et consulte GCP pour calculer les changements.

```mermaid
flowchart LR
    Dev["Poste de travail, puis GitHub Actions"] --> TF["Terraform"]
    TF --> State["État partagé dans le bucket GCS"]
    TF --> GCP["API GCP"]
    GCP --> Infra["VPC, VM, Cloud SQL, stockage, DNS et IAM"]
    Deploy["Déploiement"] -->|"SSH via IAP"| Compose["Docker Compose sur les VM"]
```

GitHub Actions vérifie le format et la validité des fichiers sur les PR. Pour mettre en service l’environnement, créer le bucket d’état puis suivre le [guide de livraison](LIVRAISON.md). Le workflow applique Terraform et déploie Compose via IAP après approbation. La section de provisionnement manuel documente le parcours depuis un poste d’équipe.

- `init` télécharge le provider et configure l’accès à l’état.
- `validate` vérifie la cohérence de la configuration à partir du schéma du provider.
- `plan` compare le code à l’infrastructure et affiche les changements prévus.
- `apply` exécute ces changements. Les ressources créées peuvent consommer le crédit GCP.

## Choix du ticket INFRA-02

| Composant | Configuration et raison |
|---|---|
| VPC | Réseau personnalisé `senzio-vpc` et sous-réseau `10.10.0.0/24` à Paris. Dans GCP, la plage d’adresses appartient au sous-réseau régional. |
| VM APP et TURN | APP `e2-standard-2` sur `10.10.0.10` reçoit le web. TURN `e2-medium` sur `10.10.0.20` relaie les appels. Les deux VM tournent sous Debian 12 à Paris (`europe-west9-a`). Leurs IPv4 publiques réservées permettent de garder des cibles DNS stables. |
| Cloud SQL | PostgreSQL 17, comme l’environnement local, en édition Enterprise avec le gabarit Google `db-f1-micro` à cœurs partagés. Une seule zone réduit le coût. Les sauvegardes et la restauration à un instant donné (PITR) sont activées. |
| Réseau Cloud SQL | Private Services Access relie le VPC au réseau de service de Google. Cloud SQL réserve `10.20.0.0/24` pour cette liaison, en plus du sous-réseau des VM, et reçoit uniquement une IP privée. APP se connecte via le Cloud SQL Auth Proxy avec son identité IAM. |
| Cloud Storage | Un bucket privé pour les fichiers, accessible au compte de service APP. Un second bucket privé et versionné conserve l’état Terraform. Terraform verrouille l’état distant pendant ses opérations pour coordonner les modifications. |
| Secret Manager | APP et TURN ont chacun leur compte de service. Les deux peuvent lire le secret HMAC commun. APP peut aussi recevoir l’accès à des secrets supplémentaires déclarés par leur nom. |
| DNS | Zone publique pour `segfault.isen.fedyna.fr`. Le domaine principal pointe vers APP. `turn.segfault.isen.fedyna.fr` pointe vers TURN. Le TTL est de 900 s. |
| SSH d’exploitation | IAP autorise le tunnel TCP 22 sur les deux VM. OS Login donne les droits Linux via les identités Google de l’équipe. Les comptes d’exploitation ont aussi un accès en lecture aux ressources Compute du projet pour que `gcloud` trouve les VM. |
| Artifact Registry | Le bootstrap de livraison crée le registre `senzio` à Paris. Terraform donne au compte APP un droit de lecture sur ce dépôt dans la région `region`. La région Terraform et celle du registre doivent correspondre. |

| Source | Destination | Ports autorisés |
|---|---|---|
| Internet | APP | TCP 80/443 pour HTTP, HTTPS et WSS |
| Internet | TURN | TCP et UDP 3478 pour STUN/TURN. UDP 49160–49259 pour le relais média |
| APP (`10.10.0.10`) | TURN | TCP 9100 pour Node Exporter, TCP 9641 pour coturn |
| Proxys IAP (`35.235.240.0/20`) | APP et TURN | TCP 22 pour l’administration SSH |

## 1. Valider sur ton poste

Depuis la racine du dépôt, avec Terraform 1.9 ou plus récent et un accès au registre HashiCorp.

```bash
terraform -chdir=infra/terraform fmt -check -recursive
terraform -chdir=infra/terraform init -backend=false -input=false
terraform -chdir=infra/terraform validate
terraform -chdir=infra/terraform/bootstrap init -backend=false -input=false
terraform -chdir=infra/terraform/bootstrap validate
```

Cette étape télécharge le provider et exécute les mêmes vérifications Terraform que la CI, sans compte GCP.

## 2. Préparer ton projet GCP et le bucket d’état

Dans la console Google Cloud, crée ou sélectionne un projet Senzio lié à ta facturation d’essai. Récupère son **ID** dans le sélecteur de projet et installe `gcloud`. Pour ce premier lancement, utilise un compte habilité à activer les API, créer les ressources et gérer les droits IAM du projet.

**Budget.** Les deux VM, les IPv4 publiques, Cloud SQL, Cloud DNS, le stockage et le trafic peuvent consommer les 273 € de crédit d’essai. Le gabarit `db-f1-micro` définit déjà le CPU et la RAM et réduit le coût de la base pour les essais. L’offre distincte Cloud SQL de 30 jours impose son propre gabarit et ne prend pas en charge les sauvegardes quotidiennes ni le PITR. Tu peux estimer le coût à Paris et créer une alerte de budget avant de provisionner. Une alerte signale la dépense sans l’arrêter. [Programme d’essai GCP](https://docs.cloud.google.com/free/docs/free-cloud-features) · [Essai Cloud SQL](https://docs.cloud.google.com/sql/docs/postgres/free-trial-instance) · [Calculateur GCP](https://cloud.google.com/products/calculator) · [Alertes de budget](https://docs.cloud.google.com/billing/docs/how-to/budgets)

```bash
export PROJECT_ID="senzio-xxxxxx" # Remplace par l’identifiant réel.
gcloud auth login
gcloud config set project "$PROJECT_ID"
gcloud auth application-default login
gcloud services enable serviceusage.googleapis.com storage.googleapis.com --project="$PROJECT_ID"
```

Le premier login sert aux commandes `gcloud`. Le second crée les identifiants locaux ADC que le provider Google et le backend GCS utilisent. [Authentification Terraform sur GCP](https://docs.cloud.google.com/docs/terraform/authentication)

Terraform a besoin d’un bucket déjà créé pour ouvrir son état GCS. Le dossier `bootstrap/` crée uniquement ce bucket et garde son propre état local. Fais cette étape une fois, depuis un poste de l’équipe, et sauvegarde `infra/terraform/bootstrap/terraform.tfstate` dans un espace privé.

```bash
terraform -chdir=infra/terraform/bootstrap init
terraform -chdir=infra/terraform/bootstrap plan -var="project_id=$PROJECT_ID" -out=bootstrap.tfplan
terraform -chdir=infra/terraform/bootstrap show bootstrap.tfplan
# Si le plan crée uniquement le bucket attendu, applique le plan relu.
terraform -chdir=infra/terraform/bootstrap apply bootstrap.tfplan
```

## 3. Planifier puis provisionner depuis un poste d’équipe

```bash
cp infra/terraform/terraform.tfvars.example infra/terraform/terraform.tfvars
# Dans terraform.tfvars, renseigne le même project_id et ton compte Google dans operator_members.
STATE_BUCKET="$(terraform -chdir=infra/terraform/bootstrap output -raw state_bucket)"
terraform -chdir=infra/terraform init -backend-config="bucket=$STATE_BUCKET"
terraform -chdir=infra/terraform plan -out=senzio.tfplan
terraform -chdir=infra/terraform show senzio.tfplan
```

Lis d’abord les lignes qui créent les VM et la base. Retrouve `db-f1-micro`, `ipv4_enabled = false` et les quatre règles de pare-feu. Dans un projet neuf, le plan doit prévoir des créations. Si l’ancien squelette a déjà créé le VPC avec un état local, sauvegarde cet état et remplace la commande d’initialisation par `terraform -chdir=infra/terraform init -migrate-state -backend-config="bucket=$STATE_BUCKET"` pour que Terraform garde la trace des ressources existantes.

Pour vérifier que le gabarit Cloud SQL est proposé dans la région du projet, consulte `gcloud sql tiers list --project="$PROJECT_ID" --filter='tier=db-f1-micro'`. L’API GCP valide la combinaison du gabarit, de la version PostgreSQL et de la région à la création. [Catalogue des gabarits Cloud SQL](https://docs.cloud.google.com/sdk/gcloud/reference/sql/tiers/list)

Quand le projet, les ressources et leur coût te conviennent, exécute le plan enregistré.

```bash
terraform -chdir=infra/terraform apply senzio.tfplan
terraform -chdir=infra/terraform output
terraform -chdir=infra/terraform plan
```

Le dernier `plan` doit indiquer qu’il n’y a plus de changement après stabilisation des API. Le bucket d’état est commun à l’équipe. Les identifiants, fichiers d’état, fichiers `.tfvars` locaux et plans restent hors de Git.

## 4. Vérifier et raccorder les services

- **SSH.** Vérifie la connexion aux deux VM avec `gcloud compute ssh senzio-app --zone=europe-west9-a --tunnel-through-iap`, puis avec `senzio-turn`. Utilise le compte renseigné dans `operator_members`.
- **Cloud SQL.** Dans la console, vérifie l’IP privée, la sauvegarde et le PITR. La sortie Terraform `cloud_sql` donne le nom de connexion, la base et le rôle IAM attendus par Compose APP. Initialise les droits SQL de ce rôle avant le premier démarrage du backend.
- **DNS.** Transmets la sortie `dns_name_servers` à l’administrateur de la zone parente pour déléguer `segfault.isen.fedyna.fr`. Fais vérifier les enregistrements existants sous ce nom avant la délégation. Ensuite, `dig +short segfault.isen.fedyna.fr A` et `dig +short turn.segfault.isen.fedyna.fr A` doivent correspondre à la sortie `vm_addresses`. [Délégation d’une zone Cloud DNS](https://docs.cloud.google.com/dns/docs/dns-overview#delegated_subzone)
- **Secret TURN.** Terraform crée le secret et les droits. Ajoute la première valeur au moment du déploiement, puis fournis la même version au backend et à coturn. Par exemple, `openssl rand -hex 32 | tr -d '\n' | gcloud secrets versions add senzio-turn-hmac --data-file=- --project="$PROJECT_ID"` génère et transfère la valeur sans l’inscrire dans Terraform.

### Initialiser les droits de migration

Fais cette opération une fois après le premier `terraform apply` et avant le premier lancement de Compose. Pour le parcours GitHub Actions, coche **Appliquer Terraform sans déployer les conteneurs** au premier lancement. L’authentification IAM permet à APP de se connecter, et les privilèges PostgreSQL déterminent ce qu’APP peut créer. Depuis PostgreSQL 15, créer des objets dans `public` exige un privilège explicite pour ce rôle. [Droits PostgreSQL pour les identités IAM](https://docs.cloud.google.com/sql/docs/postgres/add-manage-iam-users) · [Changement de droits dans PostgreSQL 15](https://www.postgresql.org/docs/release/15.0/)

1. Initialise le mot de passe de `postgres` avec un compte habilité à administrer Cloud SQL. Remplace `ID_DU_PROJET` par l’identifiant GCP.

   ```bash
   gcloud sql users set-password postgres --instance=senzio-db \
     --project=ID_DU_PROJET --prompt-for-password
   ```

2. Dans **Cloud SQL → senzio-db → Cloud SQL Studio**, connecte-toi à la base `senzio` avec l’utilisateur `postgres` et son mot de passe. Le compte Google qui ouvre Studio doit disposer du rôle **Cloud SQL Studio User**. [Connexion à Cloud SQL Studio](https://docs.cloud.google.com/sql/docs/postgres/manage-data-using-studio)

3. Exécute les deux commandes ci-dessous. Remplace `senzio-app@ID_DU_PROJET.iam` par la valeur exacte `iam_user` de la sortie Terraform `cloud_sql` ou du résumé GitHub Actions. Garde les guillemets autour du rôle.

   ```sql
   GRANT CONNECT ON DATABASE senzio TO "senzio-app@ID_DU_PROJET.iam";
   GRANT USAGE, CREATE ON SCHEMA public TO "senzio-app@ID_DU_PROJET.iam";
   ```

Au déploiement complet, le backend utilise son identité IAM pour créer les tables et appliquer les migrations.

### Exploiter les VM

Les dossiers [Compose APP](compose/vm-app) et [Compose TURN](compose/vm-turn) décrivent les conteneurs. Le workflow fournit les IP privées depuis la sortie Terraform `vm_addresses`. Terraform peut arrêter et redémarrer les VM pour appliquer un changement de taille.

Les réservations d’IP et les disques peuvent continuer à consommer du crédit quand les VM sont arrêtées. Pour retirer un environnement d’essai, commence par relire `terraform -chdir=infra/terraform plan -destroy`. Cloud SQL est protégé contre la suppression. Pour supprimer intentionnellement l’instance, il faut d’abord sauvegarder les données, appliquer `sql_deletion_protection = false`, puis relire le plan de suppression. Le bucket d’état reste géré séparément.

#### Consulter les métriques Prometheus

Prometheus tourne sur APP et interroge le backend sur `backend:9464`, Node Exporter sur le port privé `9100` des deux VM et coturn sur le port privé `9641` de TURN. Le déploiement renseigne les IP privées depuis Terraform. Les séries restent dans un volume sur APP, avec une rétention de sept jours plafonnée à 512 Mo. Grafana peut utiliser `http://prometheus:9090` comme source.

Depuis un poste d’exploitation, ouvrir le tunnel IAP, puis consulter `http://localhost:9090/targets`.

```bash
gcloud compute ssh senzio-app --zone=europe-west9-a --tunnel-through-iap -- -N -L 9090:127.0.0.1:9090
```

Les quatre cibles doivent afficher **UP**. Envoyer une requête HTTP à Senzio, établir une connexion Socket.IO en WebSocket et passer un appel relayé par TURN. Dans Prometheus, vérifier les séries suivantes.

| Source | Séries à vérifier |
|---|---|
| Backend | `senzio_http_request_duration_seconds_count`, `senzio_http_errors_total`, `senzio_websocket_connections_active` |
| VM APP et TURN | `node_cpu_seconds_total`, `node_memory_MemTotal_bytes`, `node_memory_MemAvailable_bytes`, avec le label `vm` |
| Coturn | `turn_total_allocations{job="coturn"}` pendant un appel relayé, et `turn_packet_processed{job="coturn"}` pour les paquets traités |

#### Consulter les journaux Loki

Sur APP, Grafana Alloy lit les journaux `stdout` et `stderr` des conteneurs Compose depuis le répertoire Docker en lecture seule. La collecte est limitée au projet APP et les journaux d’Alloy restent consultables avec `docker compose logs alloy`. Docker conserve au plus trois fichiers de 10 Mo par service. Loki garde sept jours de journaux sous `/mnt/senzio/observability/loki` sur le disque dédié de 10 Gio partagé avec Jaeger. Les positions de lecture d’Alloy sont aussi persistantes. Les anciens journaux sans labels Compose ne sont pas repris lors du premier déploiement.

Les streams sont filtrables par `service_name` et `environment` (par défaut `production`). Les journaux du backend gardent le niveau Pino et l’identifiant de requête dans les métadonnées `log_level` et `request_id`. Les refus REST et Socket.IO sont associés à `security.auth_denied`. Une limite de débit HTTP déclenchée est associée à `security.rate_limited`.

Les 404 Fastify enregistrent la méthode et le statut HTTP avec l’identifiant de requête. Le journal d’accès Nginx contient la méthode, le chemin, le statut, la taille et la durée de la réponse. Les erreurs de requête Nginx sont suivies via ces statuts HTTP. Les diagnostics de démarrage de Nginx restent disponibles.

Ouvrir un tunnel IAP depuis un poste d’exploitation pour interroger Loki, qui écoute sur la boucle locale de la VM APP.

```bash
gcloud compute ssh senzio-app --zone=europe-west9-a --tunnel-through-iap -- -N -L 3100:127.0.0.1:3100
```

Dans un autre terminal, consulter `/health` puis appeler `/api/v1/me` sans jeton. L’API doit renvoyer respectivement 200 et 401. Interroger ensuite Loki sur les cinq dernières minutes.

```bash
curl -sS https://segfault.isen.fedyna.fr/health
curl -sS -o /dev/null -w '%{http_code}\n' https://segfault.isen.fedyna.fr/api/v1/me

curl -fsSG http://127.0.0.1:3100/loki/api/v1/query_range \
  --data-urlencode 'query={environment="production",service_name="backend"}' \
  --data-urlencode 'since=5m'

curl -fsSG http://127.0.0.1:3100/loki/api/v1/query_range \
  --data-urlencode 'query={environment="production",service_name="backend"} | log_level="40" | json | event="security.auth_denied"' \
  --data-urlencode 'since=5m'
```

Pour rejouer la vérification en Docker sur une stack temporaire, exécuter `python .github/scripts/test-loki.py` depuis la racine du dépôt.

#### Consulter les traces Jaeger

Sur APP, OpenTelemetry relie la requête HTTP à ses opérations PostgreSQL, y compris celles d’une transaction. Les traces portent la méthode, le patron de la route, le statut HTTP et le type d’opération SQL. Elles n’incluent ni les valeurs de requête HTTP, ni les jetons, ni le texte et les valeurs des requêtes SQL.

Le backend envoie les traces par OTLP HTTP à `http://jaeger:4318/v1/traces` sur le réseau Compose privé. Jaeger conserve les traces pendant 48 heures sous `/mnt/senzio/observability/jaeger` sur le disque dédié d’APP. Le backend échantillonne 10 % des requêtes par défaut sur APP. Les sondes `/health` sont exclues de la collecte. La source Senzio Jaeger est provisionnée dans Grafana et utilise le port privé `16686`.

Ouvrir un tunnel IAP pour accéder à l’interface Jaeger et à Grafana depuis le poste d’exploitation.

```bash
gcloud compute ssh senzio-app --zone=europe-west9-a --tunnel-through-iap -- -N -L 16686:127.0.0.1:16686 -L 3001:127.0.0.1:3001
```

Ouvrir les conversations dans Senzio avec une session authentifiée. Dans Jaeger sur `http://localhost:16686` ou dans **Explore → Senzio Jaeger** sur Grafana, chercher le service `senzio-backend` et l’opération `GET /api/v1/conversations`. Une trace doit contenir l’opération PostgreSQL sous la requête HTTP. Avec l’échantillonnage de production, plusieurs chargements peuvent être nécessaires.

Le test `python .github/scripts/test-jaeger.py` utilise une vraie base PostgreSQL et échantillonne toutes ses requêtes dans une stack Docker temporaire. Il vérifie l’export OTLP, les liens entre spans, l’absence des valeurs de test sensibles, l’accès depuis Grafana et la conservation de la trace après recréation de Jaeger.

#### Consulter les tableaux de bord et les alertes Grafana

Dans Senzio, ouvrir **Paramètres → Administration → Ouvrir Grafana** pour accéder à `/admin/supervision/`. Le backend ouvre une session d’une heure pour les administrateurs plateforme actifs et Traefik fait vérifier leurs droits à chaque requête. Dans Grafana, ces comptes ont le rôle **Viewer**. Pour renouveler une session expirée, ouvrir Grafana de nouveau depuis Senzio.

Les opérations peuvent aussi ouvrir `http://localhost:3001/admin/supervision/` après avoir établi le tunnel IAP et utiliser leur compte Grafana.

Grafana provisionne les sources privées **Senzio Prometheus**, **Senzio Loki** et **Senzio Jaeger**. Les tableaux de bord sont regroupés dans le dossier **Senzio**.

| Tableau | Indicateurs |
|---|---|
| Infrastructure | Disponibilité du backend, des deux exporteurs VM et de coturn, CPU et mémoire par VM |
| API et temps réel | Requêtes et erreurs HTTP, latence p95 et connexions WebSocket actives |
| Appels et TURN | Allocations et trafic de coturn, RTT, gigue, perte de paquets et débit moyen par chemin direct ou TURN |

Les panneaux qualité d’appel utilisent les mesures de `metriques_qos_appel`. Le backend recalcule chaque minute les moyennes des cinq dernières minutes lors d’une collecte Prometheus. Les navigateurs alimentent cette table via l’API QoS pendant les appels. Les courbes distinguent les trajets directs, relayés par TURN et indéterminés. Dans **Explore**, sélectionner **Senzio Loki** pour rechercher les logs et **Senzio Jaeger** pour rechercher les traces.

Les règles sont évaluées chaque minute. Les alertes et leurs instances sont visibles dans **Alerting → Alert rules**.
Lors d’un retour à une version antérieure à OBS-03, Grafana supprime les quatre règles Senzio par UID et conserve son volume de données.

| Règle | Déclenchement |
|---|---|
| Cible indisponible | Une cible manque ou ne répond plus pendant une minute |
| Hausse des erreurs HTTP | Plus de 5 % de réponses 5xx pendant cinq minutes, avec au moins 20 requêtes sur la fenêtre de calcul, hors sondes |
| CPU ou mémoire saturés | Plus de 85 % pendant cinq minutes sur APP ou TURN |

Le test `python .github/scripts/test-grafana.py` démarre une stack temporaire, vérifie les requêtes des panneaux, lit un log et une trace via Grafana et arrête l’exporteur TURN de test pour contrôler le déclenchement de l’alerte.
