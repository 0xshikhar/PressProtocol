output "cloud_init_yaml" {
  description = "Cloud-init YAML payload suitable for Hetzner and AWS user_data."
  value       = local.cloud_init_yaml
  sensitive   = true
}

output "bootstrap_script" {
  description = "Self-contained bash bootstrap script suitable for GCP metadata startup-script."
  value       = local.bootstrap_script
  sensitive   = true
}

output "service_ports" {
  description = "Host TCP ports used by the sovereign node deployment."
  value = {
    api_http = 4000
    p2p      = 4001
    tor_socks_loopback = 9050
  }
}

output "healthcheck_path" {
  description = "HTTP path exposed by the node for health probes."
  value       = "/api/node/health"
}
