variable "node_name" {
  description = "Human-readable name advertised by the PressProtocol sovereign node."
  type        = string
  default     = "PressProtocol Sovereign Node"
}

variable "node_image" {
  description = "Container image for the PressProtocol node daemon."
  type        = string
  default     = "ghcr.io/0xshikhar/pressprotocol-node:latest"
}

variable "data_dir" {
  description = "Host directory persisted to /data inside the node container."
  type        = string
  default     = "/var/lib/pressprotocol/data"
}

variable "auto_pin_policy" {
  description = "Pinning policy for gossip-announced articles: all, whitelist, or manual."
  type        = string
  default     = "all"

  validation {
    condition     = contains(["all", "whitelist", "manual"], var.auto_pin_policy)
    error_message = "auto_pin_policy must be one of: all, whitelist, manual."
  }
}

variable "tor_enabled" {
  description = "Enable the embedded Tor daemon and v3 onion hidden service."
  type        = bool
  default     = true
}

variable "cors_origin" {
  description = "Comma-separated list of clearnet origins allowed by CORS."
  type        = string
  default     = "https://pressprotocol.com"
}

variable "public_node_url" {
  description = "Optional public HTTPS URL mapped to this node (e.g. https://node.example.com)."
  type        = string
  default     = ""
}

variable "public_app_url" {
  description = "Reader web application URL used in generated article links."
  type        = string
  default     = "https://pressprotocol.com"
}

variable "admin_api_key" {
  description = "Operator API key for protected node admin endpoints. Generated on boot if omitted."
  type        = string
  default     = ""
  sensitive   = true
}

variable "database_url" {
  description = "Optional PostgreSQL connection string. Leave empty for embedded SQLite/ephemeral mode."
  type        = string
  default     = ""
  sensitive   = true
}

variable "pinata_jwt" {
  description = "Optional Pinata JWT for hybrid fallback pinning."
  type        = string
  default     = ""
  sensitive   = true
}

variable "discord_webhook_url" {
  description = "Optional Discord webhook URL for health-check downtime and recovery alerts."
  type        = string
  default     = ""
  sensitive   = true
}

variable "telegram_bot_token" {
  description = "Optional Telegram bot token for health-check alerts."
  type        = string
  default     = ""
  sensitive   = true
}

variable "telegram_chat_id" {
  description = "Optional Telegram chat or channel ID for health-check alerts."
  type        = string
  default     = ""
}

variable "health_check_interval_minutes" {
  description = "Interval in minutes for the systemd node health-check timer."
  type        = number
  default     = 5

  validation {
    condition     = var.health_check_interval_minutes >= 1 && var.health_check_interval_minutes <= 60
    error_message = "health_check_interval_minutes must be between 1 and 60."
  }
}

variable "enable_http_proxy_ports" {
  description = "Allow ports 80 and 443 in host UFW rules alongside 22, 4000, and 4001."
  type        = bool
  default     = false
}
