#!/usr/bin/env bash
set -euo pipefail

project=${1:?Indiquer l’identifiant du projet GCP Senzio}
region=europe-west9
pool=senzio-github
provider=github
repo=Bipergie/SenzioBySegFault
publisher="senzio-publish@$project.iam.gserviceaccount.com"
delivery="senzio-delivery@$project.iam.gserviceaccount.com"
cloud=(gcloud --quiet --project="$project")

"${cloud[@]}" services enable cloudresourcemanager.googleapis.com iam.googleapis.com \
  iamcredentials.googleapis.com sts.googleapis.com artifactregistry.googleapis.com storage.googleapis.com
project_number=$("${cloud[@]}" projects describe "$project" --format='value(projectNumber)')

if ! "${cloud[@]}" artifacts repositories describe senzio --location="$region" >/dev/null 2>&1; then
  "${cloud[@]}" artifacts repositories create senzio --location="$region" --repository-format=docker
fi

for account in "$publisher" "$delivery"; do
  if ! "${cloud[@]}" iam service-accounts describe "$account" >/dev/null 2>&1; then
    "${cloud[@]}" iam service-accounts create "${account%%@*}"
  fi
done

if ! "${cloud[@]}" iam workload-identity-pools describe "$pool" --location=global >/dev/null 2>&1; then
  "${cloud[@]}" iam workload-identity-pools create "$pool" --location=global --display-name='Senzio GitHub Actions'
fi

condition="assertion.repository_id == '1468613064' && assertion.repository_owner_id == '133523683'"
condition+=" && assertion.ref == 'refs/heads/main'"
condition+=" && assertion.workflow_ref == '$repo/.github/workflows/ci.yml@refs/heads/main'"
condition+=" && assertion.job_workflow_ref == '$repo/.github/workflows/delivery.yml@refs/heads/main'"
condition+=" && assertion.event_name in ['push', 'workflow_dispatch']"
provider_config=(--location=global --workload-identity-pool="$pool"
  --issuer-uri=https://token.actions.githubusercontent.com
  --attribute-mapping=google.subject=assertion.sub --attribute-condition="$condition")
if "${cloud[@]}" iam workload-identity-pools providers describe "$provider" \
  --location=global --workload-identity-pool="$pool" >/dev/null 2>&1; then
  "${cloud[@]}" iam workload-identity-pools providers update-oidc "$provider" "${provider_config[@]}"
else
  "${cloud[@]}" iam workload-identity-pools providers create-oidc "$provider" "${provider_config[@]}"
fi

principal="principal://iam.googleapis.com/projects/$project_number/locations/global/workloadIdentityPools/$pool/subject/repo:$repo"
"${cloud[@]}" iam service-accounts add-iam-policy-binding "$publisher" \
  --role=roles/iam.workloadIdentityUser --member="$principal:ref:refs/heads/main"
"${cloud[@]}" iam service-accounts add-iam-policy-binding "$delivery" \
  --role=roles/iam.workloadIdentityUser --member="$principal:environment:production"

"${cloud[@]}" artifacts repositories add-iam-policy-binding senzio --location="$region" \
  --role=roles/artifactregistry.writer --member="serviceAccount:$publisher"
"${cloud[@]}" artifacts repositories add-iam-policy-binding senzio --location="$region" \
  --role=roles/artifactregistry.admin --member="serviceAccount:$delivery"

# Le compte approuvé gère les ressources et leurs politiques IAM dans le projet Senzio.
roles=(serviceusage.serviceUsageAdmin resourcemanager.projectIamAdmin
  compute.networkAdmin compute.securityAdmin compute.instanceAdmin.v1
  iam.serviceAccountAdmin iam.serviceAccountUser dns.admin cloudsql.admin
  servicenetworking.networksAdmin iap.admin secretmanager.admin storage.admin)
for role in "${roles[@]}"; do
  "${cloud[@]}" projects add-iam-policy-binding "$project" --condition=None \
    --role="roles/$role" --member="serviceAccount:$delivery"
done

printf '\n%s\n' \
  "GCP_PROJECT_ID=$project" \
  "GCP_WORKLOAD_IDENTITY_PROVIDER=projects/$project_number/locations/global/workloadIdentityPools/$pool/providers/$provider" \
  "GCP_PUBLISH_SERVICE_ACCOUNT=$publisher" \
  "GCP_DELIVERY_SERVICE_ACCOUNT=$delivery"
