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

data "aws_ami" "ubuntu" {
  most_recent = true
  owners      = ["099720109477"] # Canonical

  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"]
  }

  filter {
    name   = "virtualization-type"
    values = ["hvm"]
  }
}

resource "aws_key_pair" "operator" {
  count      = var.ssh_public_key != "" ? 1 : 0
  key_name   = "${var.instance_name}-ssh"
  public_key = trimspace(var.ssh_public_key)
}

resource "aws_security_group" "node" {
  name_prefix = "${var.instance_name}-sg-"
  description = "Security group for PressProtocol autonomous sovereign node"

  dynamic "ingress" {
    for_each = length(var.allowed_ssh_cidrs) > 0 ? [1] : []
    content {
      description = "SSH access"
      from_port   = 22
      to_port     = 22
      protocol    = "tcp"
      cidr_blocks = var.allowed_ssh_cidrs
    }
  }

  ingress {
    description = "PressProtocol Node API"
    from_port   = 4000
    to_port     = 4000
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  ingress {
    description = "PressProtocol P2P Swarm"
    from_port   = 4001
    to_port     = 4001
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  dynamic "ingress" {
    for_each = var.enable_http_proxy_ports ? [80, 443] : []
    content {
      description = "Optional TLS reverse proxy port ${ingress.value}"
      from_port   = ingress.value
      to_port     = ingress.value
      protocol    = "tcp"
      cidr_blocks = ["0.0.0.0/0"]
    }
  }

  egress {
    description = "Allow outbound IPFS DHT, Tor, and webhook traffic"
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = {
    Name       = "${var.instance_name}-sg"
    app        = "pressprotocol"
    managed_by = "terraform"
  }
}

resource "aws_instance" "node" {
  ami                         = data.aws_ami.ubuntu.id
  instance_type               = var.instance_type
  key_name                    = var.ssh_public_key != "" ? aws_key_pair.operator[0].key_name : var.key_name
  vpc_security_group_ids      = [aws_security_group.node.id]
  associate_public_ip_address = true
  user_data_base64            = base64encode(module.node.cloud_init_yaml)

  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  root_block_device {
    volume_type = "gp3"
    volume_size = var.root_volume_size_gb
    encrypted   = true
  }

  tags = {
    Name       = var.instance_name
    app        = "pressprotocol"
    managed_by = "terraform"
  }
}
