resource "google_storage_bucket" "files" {
  name                        = "${var.project_id}-senzio-files"
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
}

resource "google_storage_bucket_iam_member" "app_files" {
  bucket = google_storage_bucket.files.name
  role   = "roles/storage.objectUser"
  member = google_service_account.vm["app"].member
}

# ADC sur la VM APP : signer les liens V4 avec son propre compte, sans clé exportée.
resource "google_service_account_iam_member" "app_files_signing" {
  service_account_id = google_service_account.vm["app"].name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = google_service_account.vm["app"].member
}
