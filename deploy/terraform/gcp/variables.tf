variable "gcp_project" {
  description = "Google Cloud project ID."
  type        = string
}

variable "gcp_region" {
  description = "Google Cloud region."
  type        = string
  default     = "us-central1"
}

variable "gcp_zone" {
  description = "Google Cloud compute zone."
  type        = string
  default     = "us-central1-a"
}

variable "network_name" {
  description = "VPC network name in which to place the VM and firewall rules."
  type        = string
  default     = "default"
}

variable "instance_name" {
  description = "GCE instance resource name."
  type        = string
  default     = "pressprotocol-node"
}

variable "node_name" {
  description = "Human-readable name advertised by the PressProtocol node."
  type        = string
  default     = "PressProtocol GCP Node"
}

variable "machine_type" {
  description = "GCE machine type."
  type        = string
  default     = "e2-small"
}

variable "disk_size_gb" {
  description = "Persistent pd-balanced boot disk size in GiB."
  type        = number
  default     = 30
}

variable "ssh_username" {
  description = "Optional Linux username when attaching ssh_public_key in instance metadata."
  type        = string
  default     = "pressprotocol"
}

variable "ssh_public_key" {
  description = "Optional SSH public key to register on the instance."
  type        = string
  default     = ""
}

variable "allowed_ssh_cidrs" {
  description = "CIDR blocks permitted to reach SSH port 22."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}

variable "enable_http_proxy_ports" {
  description = "Open TCP ports 80 and 443 in the VPC firewall for an optional TLS reverse proxy."
  type        = bool
  default     = false
}

variable "node_image" {
  description = "Container image for the PressProtocol node daemon."
  type        = string
  default     = "ghcr.io/0xshikhar/pressprotocol-node:latest"
}

variable "auto_pin_policy" {
  description = "Pinning policy for gossip-announced articles: all, whitelist, or manual."
  type        = string
  default     = "all"
}

variable "tor_enabled" {
  description = "Enable the embedded Tor daemon and v3 onion hidden service."
  type        = bool
  default     = true
}

variable "cors_origin" {
  description = "Comma-separated allowed CORS origins."
  type        = string
  default     = "https://pressprotocol.com"
}

variable "public_node_url" {
  description = "Optional public HTTPS URL mapped to this node."
  type        = string
  default     = ""
}

variable "public_app_url" {
  description = "Reader web application URL."
  type        = string
  default     = "https://pressprotocol.com"
}

variable "admin_api_key" {
  description = "Optional operator key for admin API routes."
  type        = string
  default     = ""
  sensitive   = true
}

variable "database_url" {
  description = "Optional PostgreSQL connection string."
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
  description = "Optional Discord webhook URL for health alerts."
  type        = string
  default     = ""
  sensitive   = true
}

variable "telegram_bot_token" {
  description = "Optional Telegram bot token for health alerts."
  type        = string
  default     = ""
  sensitive   = true
}

variable "telegram_chat_id" {
  description = "Optional Telegram chat ID for health alerts."
  type        = string
  default     = ""
}

variable "health_check_interval_minutes" {
  description = "Health-check timer interval in minutes."
  type        = number
  default     = 5
}
