output "instance_id" {
  description = "EC2 instance ID."
  value       = aws_instance.node.id
}

output "public_ip" {
  description = "Public IPv4 address of the EC2 instance."
  value       = aws_instance.node.public_ip
}

output "health_url" {
  description = "HTTP health probe endpoint."
  value       = "http://${aws_instance.node.public_ip}:4000${module.node.healthcheck_path}"
}

output "onion_hostname_command" {
  description = "Command to read the generated Tor v3 onion hostname once boot completes."
  value       = "ssh ubuntu@${aws_instance.node.public_ip} 'sudo cat /var/lib/pressprotocol/data/tor/onion_service/hostname'"
}
