# Terraform crée l'emplacement et ses droits. La valeur est ajoutée dans Secret Manager au déploiement.
resource "google_secret_manager_secret" "turn_hmac" {
  secret_id = "senzio-turn-hmac"

  replication {
    auto {}
  }

  depends_on = [google_project_service.api["secretmanager.googleapis.com"]]
}

resource "google_secret_manager_secret_iam_member" "turn_hmac" {
  for_each = local.vms

  secret_id = google_secret_manager_secret.turn_hmac.id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.vm[each.key].member
}

resource "google_secret_manager_secret" "app" {
  for_each = setunion(var.app_secret_ids, ["senzio-message-encryption-key"])

  secret_id = each.key

  replication {
    auto {}
  }

  depends_on = [google_project_service.api["secretmanager.googleapis.com"]]
}

resource "google_secret_manager_secret_iam_member" "app" {
  for_each = google_secret_manager_secret.app

  secret_id = each.value.id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.vm["app"].member
}
