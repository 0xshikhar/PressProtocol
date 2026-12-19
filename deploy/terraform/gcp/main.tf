module "node" {
  source = "../modules/node"

  node_name                     = var.node_name
  node_image                    = var.node_image
  auto_pin_policy               = var.auto_pin_policy
  tor_enabled                   = var.tor_enabled
  cors_origin                   = var.cors_origin
  public_node_url               = var.public_node_url
  public_app_url                = var.public_app_url
  admin_api_key                 = var.admin_api_key
  database_url                  = var.database_url
  pinata_jwt                    = var.pinata_jwt
  discord_webhook_url           = var.discord_webhook_url
  telegram_bot_token            = var.telegram_bot_token
  telegram_chat_id              = var.telegram_chat_id
  health_check_interval_minutes = var.health_check_interval_minutes
  enable_http_proxy_ports       = var.enable_http_proxy_ports
}

locals {
  node_network_tag = "pressprotocol-node"
  base_ports       = ["4000", "4001"]
  proxy_ports      = var.enable_http_proxy_ports ? ["80", "443"] : []
}

resource "google_compute_firewall" "node_service" {
  name    = "${var.instance_name}-allow-service"
  network = var.network_name

  allow {
    protocol = "tcp"
    ports    = concat(local.base_ports, local.proxy_ports)
  }

  source_ranges = ["0.0.0.0/0"]
  target_tags   = [local.node_network_tag]
}

resource "google_compute_firewall" "node_ssh" {
  count   = length(var.allowed_ssh_cidrs) > 0 ? 1 : 0
  name    = "${var.instance_name}-allow-ssh"
  network = var.network_name

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }

  source_ranges = var.allowed_ssh_cidrs
  target_tags   = [local.node_network_tag]
}

resource "google_compute_instance" "node" {
  name         = var.instance_name
  machine_type = var.machine_type
  zone         = var.gcp_zone
  tags         = [local.node_network_tag]

  boot_disk {
    initialize_params {
      image = "ubuntu-os-cloud/ubuntu-2404-lts-amd64"
      size  = var.disk_size_gb
      type  = "pd-balanced"
    }
  }

  network_interface {
    network = var.network_name
    access_config {}
  }

  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  metadata = merge(
    {
      startup-script = module.node.bootstrap_script
    },
    var.ssh_public_key != "" ? {
      ssh-keys = "${var.ssh_username}:${trimspace(var.ssh_public_key)}"
    } : {}
  )

  labels = {
    app        = "pressprotocol"
    managed_by = "terraform"
  }
}
