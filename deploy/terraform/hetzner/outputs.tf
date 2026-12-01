output "server_id" {
  description = "Hetzner server ID."
  value       = hcloud_server.node.id
}

output "public_ipv4" {
  description = "Public IPv4 address of the node."
  value       = hcloud_server.node.ipv4_address
}

output "public_ipv6" {
  description = "Public IPv6 address of the node."
  value       = hcloud_server.node.ipv6_address
}

output "health_url" {
  description = "HTTP health probe endpoint."
  value       = "http://${hcloud_server.node.ipv4_address}:4000${module.node.healthcheck_path}"
}

output "onion_hostname_command" {
  description = "Command to read the generated Tor v3 onion hostname once boot completes."
  value       = "ssh root@${hcloud_server.node.ipv4_address} 'cat /var/lib/pressprotocol/data/tor/onion_service/hostname'"
}
