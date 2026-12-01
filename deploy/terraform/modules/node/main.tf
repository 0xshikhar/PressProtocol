terraform {
  required_version = ">= 1.5.0"
}

locals {
  bootstrap_script = templatefile("${path.module}/templates/bootstrap.sh.tftpl", {
    node_name                    = var.node_name
    node_image                   = var.node_image
    data_dir                     = var.data_dir
    auto_pin_policy              = var.auto_pin_policy
    tor_enabled                  = tostring(var.tor_enabled)
    cors_origin                  = var.cors_origin
    public_node_url              = var.public_node_url
    public_app_url               = var.public_app_url
    admin_api_key                = var.admin_api_key
    database_url                 = var.database_url
    pinata_jwt                   = var.pinata_jwt
    discord_webhook_url          = var.discord_webhook_url
    telegram_bot_token           = var.telegram_bot_token
    telegram_chat_id             = var.telegram_chat_id
    health_check_interval_min    = tostring(var.health_check_interval_minutes)
    enable_http_proxy_ports      = var.enable_http_proxy_ports
  })

  cloud_init_yaml = <<-EOT
#cloud-config
package_update: true
write_files:
  - path: /usr/local/sbin/pressprotocol-bootstrap.sh
    permissions: "0700"
    owner: root:root
    encoding: b64
    content: ${base64encode(local.bootstrap_script)}
runcmd:
  - ["/usr/local/sbin/pressprotocol-bootstrap.sh"]
EOT
}
