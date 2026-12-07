locals {
  # Les IP privées sont calculées depuis le sous-réseau, avec les fins .10 et .20 par défaut.
  vms = {
    app = {
      machine_type = "e2-standard-2"
      private_ip   = cidrhost(var.subnet_cidr, 10)
    }
    turn = {
      machine_type = "e2-medium"
      private_ip   = cidrhost(var.subnet_cidr, 20)
    }
  }
}

resource "google_compute_address" "public" {
  for_each = local.vms

  name         = "senzio-${each.key}-public"
  address_type = "EXTERNAL"
  region       = var.region

  depends_on = [google_project_service.api["compute.googleapis.com"]]
}

resource "google_service_account" "vm" {
  for_each = local.vms

  account_id   = "senzio-${each.key}"
  display_name = "VM Senzio ${upper(each.key)}"

  depends_on = [google_project_service.api["iam.googleapis.com"]]
}

resource "google_compute_instance" "vm" {
  for_each = local.vms

  name                      = "senzio-${each.key}"
  machine_type              = each.value.machine_type
  zone                      = var.zone
  tags                      = ["senzio-${each.key}"]
  allow_stopping_for_update = true

  boot_disk {
    initialize_params {
      image = "debian-cloud/debian-12"
      size  = 20
      type  = "pd-balanced"
    }
  }

  network_interface {
    subnetwork = google_compute_subnetwork.main.id
    network_ip = each.value.private_ip

    access_config {
      # Le DNS continue de pointer vers la même IP publique si on recrée la VM.
      nat_ip = google_compute_address.public[each.key].address
    }
  }

  metadata = {
    enable-oslogin          = "TRUE"
    block-project-ssh-keys  = "TRUE"
    enable-guest-attributes = "TRUE"
  }

  service_account {
    # Les rôles IAM du compte déterminent quels appels aux API restent permis.
    email  = google_service_account.vm[each.key].email
    scopes = ["cloud-platform"]
  }

  # Le disque d’observabilité est géré indépendamment de la VM APP.
  lifecycle {
    ignore_changes = [attached_disk]
  }

  depends_on = [google_project_service.api["oslogin.googleapis.com"]]
}

resource "google_compute_disk" "observability" {
  name = "senzio-observability"
  type = "pd-balanced"
  zone = var.zone
  size = 10

  depends_on = [google_project_service.api["compute.googleapis.com"]]
}

resource "google_compute_attached_disk" "observability" {
  disk        = google_compute_disk.observability.id
  instance    = google_compute_instance.vm["app"].id
  device_name = "senzio-observability"
}
