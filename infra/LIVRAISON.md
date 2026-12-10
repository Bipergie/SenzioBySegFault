# Livraison de Senzio sur GCP

Les PR vers `dev` et `main` exécutent la CI, dont Vitest, CodeQL, ClamAV et Trivy. Après fusion sur `main`, la CI valide aussi les applications et les configurations même si elles n'ont pas changé. Quand `GCP_DELIVERY_ENABLED` vaut `true`, le workflow construit les deux images de production et scanne ces images avec Trivy. Il les publie dans Artifact Registry, puis signe leurs digests avec cosign via l’identité GitHub Actions.

Le job `production` attend une approbation. Après l’accord, il vérifie les signatures et refuse les relances d’un commit qui n’est plus en tête de `main`. Il vérifie de nouveau le commit juste avant `terraform apply`, puis déploie les stacks Compose via IAP et OS Login.

Les deux VM vérifient leurs images et l’accès à leur version du secret avant la bascule. APP vérifie aussi la connexion PostgreSQL via un proxy de test. Au déploiement, APP exécute les migrations avant de démarrer le backend. Le workflow compare ensuite les images actives aux digests attendus et vérifie la page d’accueil et `/health` en HTTPS. Depuis le runner, il vérifie le DNS et une réponse STUN, puis demande une allocation TURN sur UDP et une sur TCP. Les identifiants de sonde proviennent du même générateur Node.js que l’API, exécuté dans le conteneur backend en service. Les deux allocations doivent renvoyer l’IP publique de TURN et un port UDP dans la plage 49160–49259. Le backend actif dépose aussi un objet temporaire dans Cloud Storage, vérifie son téléchargement signé puis le supprime avant la validation de la bascule.

## Reprise après un échec

Chaque VM conserve sous `/opt/senzio` les fichiers Compose par version, avec les digests et le numéro du secret. Le journal sur APP enregistre une version comme validée après les sondes. En cas d’échec après la bascule, le workflow restaure cette version sur APP et TURN et retire les conteneurs des services absents de la version rétablie. Au premier lancement, il arrête les conteneurs partiellement déployés et conserve les volumes. Si la reprise est interrompue, le prochain lancement reprend le journal avant de préparer une nouvelle bascule.

Pour une rotation TURN, garder la version du secret en cours activée jusqu’à la validation du nouveau déploiement. La reprise redémarre les stacks avec leurs images et leur ancienne version du secret. Les migrations SQL déjà validées restent en base et doivent être compatibles avec la version de repli.

### Première mise en service du chiffrement des messages

Sur un environnement existant, lancer d’abord le workflow en mode provisionnement seul,
puis créer le secret et renseigner sa version comme indiqué ci-dessous. Planifier une
fenêtre de maintenance et vérifier la disponibilité d’une sauvegarde Cloud SQL avant
la migration `0008`. Elle verrouille et réécrit la table `messages`. Préserver la clé
séparément des sauvegardes. Une nouvelle valeur exige une migration de rechiffrement.

Après application de `0008`, si la version de repli est antérieure au chiffrement,
le workflow conserve les stacks en place et laisse la bascule en attente. Relancer
le workflow complet sur la tête de `main` avec une image APP compatible et la même clé
de chiffrement. La nouvelle tentative prépare les deux stacks et vérifie la clé
contre Cloud SQL avant de remplacer la bascule en attente. Le journal valide la
nouvelle version après les sondes APP et TURN. Un retour à l’ancien schéma exige une
restauration Cloud SQL et peut perdre les écritures postérieures à la sauvegarde.

Grafana conserve sa base et ses tableaux de bord dans le volume nommé `grafana_data`. Lors de la première bascule, le workflow arrête brièvement l’ancien conteneur et recopie ses données. Un échec avant la copie laisse le conteneur historique en place lors de la reprise. Une fois la copie validée, la reprise réutilise le volume nommé.

Terraform attache à APP le disque `senzio-observability` de 10 Gio. La préparation monte ce disque sur `/mnt/senzio/observability` avant la bascule. Loki et Jaeger y écrivent leurs données. La livraison valide leurs API, l’état de Grafana et la collecte dans Loki d’une requête de test journalisée par Nginx et relayée par Alloy.

## Préparer le projet et GitHub

1. Utiliser un projet GCP dédié à Senzio avec facturation active. Avec un compte administrateur authentifié par `gcloud auth login`, exécuter `bash infra/bootstrap-delivery.sh ID_DU_PROJET`. Le script crée le dépôt Artifact Registry et configure les identités fédérées, sans clé de compte de service. Il affiche les valeurs à reporter dans GitHub. Si le fournisseur a été créé avant le transfert du dépôt vers Bipergie, relancer le bootstrap pour mettre à jour la condition WIF et autoriser les nouveaux sujets OIDC sur les deux comptes de service.
2. Créer le bucket GCS d’état depuis `infra/terraform/bootstrap` en suivant le [guide Terraform](README.md). Conserver le nom du bucket et ranger l’état local du bootstrap dans un emplacement privé. Si un état existe déjà, le migrer avant le premier apply automatisé.
3. Dans **Settings → Environments**, créer `production`, limiter les déploiements à `main`, ajouter un approbateur dans **Required reviewers**, activer **Prevent self-review** et désactiver le contournement par les administrateurs. Enregistrer les variables ci-dessous aux emplacements indiqués.

- **Dépôt** — **Settings → Secrets and variables → Actions → Variables → New repository variable**.
- **Environnement `production`** — **Settings → Environments → production → Environment variables → Add variable**.

| Emplacement | Variable | Valeur |
|---|---|---|
| Dépôt | `GCP_PROJECT_ID`, `GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_PUBLISH_SERVICE_ACCOUNT` | Valeurs affichées par le bootstrap |
| Dépôt | `GCP_TF_STATE_BUCKET` | Nom du bucket d’état |
| Dépôt | `GCP_OPERATOR_MEMBERS` | Tableau JSON des opérateurs, par exemple `["user:prenom@example.com"]` |
| Dépôt | `ENTRA_FRONTEND_CLIENT_ID` | ID client de l’inscription frontend |
| Dépôt | `ENTRA_API_CLIENT_ID` | ID client de l’inscription API |
| Dépôt | `ENTRA_TENANT_ID` | ID de l’annuaire Entra |
| Environnement `production` | `GCP_DELIVERY_SERVICE_ACCOUNT` | Valeur affichée par le bootstrap |
| Environnement `production` | `ACME_EMAIL` | Adresse de contact pour les certificats |
| Environnement `production` | `TURN_SECRET_VERSION` | Numéro renvoyé par Secret Manager à la création de la première version du secret TURN |
| Environnement `production` | `MESSAGE_ENCRYPTION_KEY_VERSION` | Version du secret `senzio-message-encryption-key`, accessible à la VM APP |

Configurer l’URI de redirection HTTPS du domaine APP dans l’inscription SPA Entra. Les variables Entra ci-dessus sont des identifiants publics. La valeur HMAC reste dans Secret Manager et chaque VM la lit avec son propre compte de service.

[Approbation d’un déploiement GitHub](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) · [Fédération d’identité GCP](https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-deployment-pipelines)

## Premier déploiement

1. Fusionner INFRA-05, puis INFRA-02, et promouvoir les changements de `dev` vers `main`.
2. Dans **Actions → CI → Run workflow**, sélectionner `main`, cocher **Appliquer Terraform sans déployer les conteneurs**, lancer le workflow et faire approuver `production`. Le résumé affiche les serveurs DNS et l’identité PostgreSQL APP.
3. Demander la délégation du domaine vers les serveurs Cloud DNS et vérifier les enregistrements A du domaine APP et de `turn.<domaine>`. Suivre ensuite la procédure [Initialiser les droits de migration](README.md#initialiser-les-droits-de-migration) avec l’identité PostgreSQL APP affichée dans le résumé du premier lancement.

4. Ajouter la première version des deux secrets et reporter les numéros dans
   `TURN_SECRET_VERSION` et `MESSAGE_ENCRYPTION_KEY_VERSION`.

   ```bash
   openssl rand -hex 32 | tr -d '\n' |
     gcloud secrets versions add senzio-turn-hmac --data-file=- --project=ID_DU_PROJET
   openssl rand -hex 32 | tr -d '\n' |
     gcloud secrets versions add senzio-message-encryption-key --data-file=- --project=ID_DU_PROJET
   ```

5. Relancer **Actions → CI → Run workflow** sur `main`, cette fois avec l’option de provisionnement seul décochée. Vérifier que le job `production` attend l’approbation, puis l’approuver. Comparer les digests APP affichés dans les journaux de production à ceux du résumé de publication. Les sondes HTTPS, STUN et TURN sur UDP et TCP doivent réussir.

Après ce premier succès, définir la variable de dépôt `GCP_DELIVERY_ENABLED=true`. Les pushes suivants sur `main` utilisent le même parcours avec approbation. Une relance complète refait la CI et publie avec des tags propres à la tentative.

[Délégation Cloud DNS](https://docs.cloud.google.com/dns/docs/dns-overview#delegated_subzone) · [Privilèges PostgreSQL pour les identités IAM](https://docs.cloud.google.com/sql/docs/postgres/add-manage-iam-users)
