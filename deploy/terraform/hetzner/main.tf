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

resource "hcloud_ssh_key" "operator" {
  count      = var.ssh_public_key != "" ? 1 : 0
  name       = "${var.instance_name}-ssh"
  public_key = trimspace(var.ssh_public_key)
}

resource "hcloud_firewall" "node" {
  name = "${var.instance_name}-fw"

  dynamic "rule" {
    for_each = length(var.allowed_ssh_cidrs) > 0 ? [1] : []
    content {
      direction  = "in"
      protocol   = "tcp"
      port       = "22"
      source_ips = var.allowed_ssh_cidrs
    }
  }

  rule {
    direction  = "in"
    protocol   = "tcp"
    port       = "4000"
    source_ips = ["0.0.0.0/0", "::/0"]
  }

  rule {
    direction  = "in"
    protocol   = "tcp"
    port       = "4001"
    source_ips = ["0.0.0.0/0", "::/0"]
  }

  dynamic "rule" {
    for_each = var.enable_http_proxy_ports ? ["80", "443"] : []
    content {
      direction  = "in"
      protocol   = "tcp"
      port       = rule.value
      source_ips = ["0.0.0.0/0", "::/0"]
    }
  }
}

resource "hcloud_server" "node" {
  name         = var.instance_name
  image        = var.image
  server_type  = var.server_type
  location     = var.location
  firewall_ids = [hcloud_firewall.node.id]
  ssh_keys = concat(
    var.ssh_key_names,
    [for k in hcloud_ssh_key.operator : k.id]
  )
  user_data = module.node.cloud_init_yaml

  public_net {
    ipv4_enabled = true
    ipv6_enabled = true
  }

  labels = {
    app        = "pressprotocol"
    managed_by = "terraform"
  }
}
