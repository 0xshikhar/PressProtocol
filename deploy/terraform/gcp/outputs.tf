output "instance_id" {
  description = "Compute Engine instance ID."
  value       = google_compute_instance.node.instance_id
}

output "public_ip" {
  description = "External IPv4 address assigned to the GCE instance."
  value       = google_compute_instance.node.network_interface[0].access_config[0].nat_ip
}

output "health_url" {
  description = "HTTP health probe endpoint."
  value       = "http://${google_compute_instance.node.network_interface[0].access_config[0].nat_ip}:4000${module.node.healthcheck_path}"
}

output "onion_hostname_command" {
  description = "Command to read the generated Tor v3 onion hostname once boot completes."
  value       = "gcloud compute ssh ${var.instance_name} --zone ${var.gcp_zone} --command 'sudo cat /var/lib/pressprotocol/data/tor/onion_service/hostname'"
}
