# PressProtocol Multi-Cloud Terraform & OpenTofu Blueprints

Provision a hardened PressProtocol Sovereign Node running the autonomous container (`ghcr.io/0xshikhar/pressprotocol-node:latest`) with persistent storage, embedded Tor v3 onion hidden service bootstrapping, UFW host firewalling, and systemd health-check webhook alerting (Discord and Telegram).

## Directory Layout

- `modules/node/` - Shared cloud-init / bash bootstrap generator, systemd service + health-check timer, and firewall rules.
- `hetzner/` - Hetzner Cloud (`hcloud_server`, `hcloud_firewall`, optional SSH key upload).
- `aws/` - AWS EC2 (Ubuntu 24.04 LTS, encrypted `gp3` root volume, IMDSv2 required, security group).
- `gcp/` - Google Compute Engine (Shielded Ubuntu 24.04 LTS VM, VPC firewall rules).

## Quick Start (OpenTofu or Terraform >= 1.5)

Pick a provider directory (`hetzner`, `aws`, or `gcp`):

```bash
cd deploy/terraform/hetzner
cp terraform.tfvars.example terraform.tfvars
# Edit terraform.tfvars with your SSH public key, restricted SSH CIDR, and optional webhooks
tofu init
tofu plan
tofu apply
```

Replace `tofu` with `terraform` if using HashiCorp Terraform.

## Security Defaults

- Port `4000/tcp` (Node HTTP API) and `4001/tcp` (libp2p swarm) are exposed publicly.
- Tor SOCKS5 port `9050/tcp` is bound strictly to `127.0.0.1` and never opened in cloud or host UFW firewalls.
- Node secrets (`ADMIN_API_KEY`, `DATABASE_URL`, `PINATA_JWT`) are written with mode `0600` under `/etc/pressprotocol/node.env` rather than passed on process command lines.
- Always restrict `allowed_ssh_cidrs` to your operator IP CIDR (`["203.0.113.10/32"]`) before applying in production.

## Retrieving Your Tor `.onion` Address

Wait 60-90 seconds after provisioning for Docker pull and Tor circuit initialization, then run the `onion_hostname_command` printed in Terraform outputs, or inspect:

```bash
sudo cat /var/lib/pressprotocol/data/tor/onion_service/hostname
```

## Automated Health Alerting

When `discord_webhook_url` or `telegram_bot_token` + `telegram_chat_id` is configured, `pressprotocol-healthcheck.timer` probes `http://127.0.0.1:4000/api/node/health` every `health_check_interval_minutes` minutes and sends transition notifications on outage and recovery.
