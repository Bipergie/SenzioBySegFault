resource "google_project_service" "api" {
  for_each = toset([
    "cloudresourcemanager.googleapis.com",
    "compute.googleapis.com",
    "dns.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
    "iap.googleapis.com",
    "oslogin.googleapis.com",
    "secretmanager.googleapis.com",
    "servicenetworking.googleapis.com",
    "sqladmin.googleapis.com",
  ])

  # D'autres ressources du projet peuvent continuer à utiliser ces API.
  service            = each.key
  disable_on_destroy = false
}

resource "google_compute_network" "vpc" {
  name                    = "senzio-vpc"
  auto_create_subnetworks = false

  depends_on = [google_project_service.api["compute.googleapis.com"]]
}

resource "google_compute_subnetwork" "main" {
  name          = "senzio-subnet"
  ip_cidr_range = var.subnet_cidr
  region        = var.region
  network       = google_compute_network.vpc.id
}

resource "google_compute_firewall" "web" {
  name          = "senzio-allow-web"
  network       = google_compute_network.vpc.id
  source_ranges = ["0.0.0.0/0"]
  target_tags   = ["senzio-app"]

  # Traefik utilise 80 pour le certificat et la redirection vers HTTPS.
  allow {
    protocol = "tcp"
    ports    = ["80", "443"]
  }
}

resource "google_compute_firewall" "turn" {
  name          = "senzio-allow-turn"
  network       = google_compute_network.vpc.id
  source_ranges = ["0.0.0.0/0"]
  target_tags   = ["senzio-turn"]

  allow {
    protocol = "tcp"
    ports    = ["3478"]
  }

  # Le port 3478 sert à demander un relais. La plage UDP transporte les médias relayés.
  allow {
    protocol = "udp"
    ports    = ["3478", "49160-49259"]
  }
}

resource "google_compute_firewall" "turn_metrics" {
  name    = "senzio-allow-turn-metrics"
  network = google_compute_network.vpc.id
  # Un /32 désigne une seule adresse IPv4, celle d'APP.
  source_ranges = ["${local.vms.app.private_ip}/32"]
  target_tags   = ["senzio-turn"]

  allow {
    protocol = "tcp"
    ports    = ["9100", "9641"]
  }
}

resource "google_compute_firewall" "iap_ssh" {
  name    = "senzio-allow-iap-ssh"
  network = google_compute_network.vpc.id
  # Les proxys IAP se connectent sur ce port après avoir vérifié l'identité.
  source_ranges = ["35.235.240.0/20"]
  target_tags   = ["senzio-app", "senzio-turn"]

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
}
