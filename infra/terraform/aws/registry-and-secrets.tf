locals {
  services         = ["gateway", "catalog", "orders", "payments", "notifications"]
  db_host          = aws_db_instance.main.address
  db_pass          = random_password.db.result
  replica_url_part = var.db_read_replica ? aws_db_instance.replica[0].address : ""
}

resource "aws_ecr_repository" "service" {
  for_each             = toset(local.services)
  name                 = "${var.name}/${each.key}"
  image_tag_mutability = "IMMUTABLE" # a tag always means the same image -> safe rollbacks
  image_scanning_configuration { scan_on_push = true }
}

resource "aws_ecr_lifecycle_policy" "service" {
  for_each   = aws_ecr_repository.service
  repository = each.value.name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the last 50 images"
      selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 50 }
      action       = { type = "expire" }
    }]
  })
}

resource "random_password" "jwt" {
  length  = 48
  special = false
}

# All app secrets in one Secrets Manager secret. External Secrets Operator syncs it into the
# Kubernetes Secret "scale-training-secrets" (keys match infra/helm values).
# NOTE: values also live in the Terraform state -> keep the state encrypted and access-controlled.
resource "aws_secretsmanager_secret" "app" {
  name_prefix = "${var.name}/${var.environment}/app-"
}

resource "aws_secretsmanager_secret_version" "app" {
  secret_id = aws_secretsmanager_secret.app.id
  secret_string = jsonencode({
    JWT_SECRET                 = random_password.jwt.result
    ADMIN_DATABASE_URL         = "postgres://app:${local.db_pass}@${local.db_host}:5432/app?sslmode=no-verify"
    CATALOG_DATABASE_URL       = "postgres://app:${local.db_pass}@${local.db_host}:5432/catalog?sslmode=no-verify"
    ORDERS_DATABASE_URL        = "postgres://app:${local.db_pass}@${local.db_host}:5432/orders?sslmode=no-verify"
    PAYMENTS_DATABASE_URL      = "postgres://app:${local.db_pass}@${local.db_host}:5432/payments?sslmode=no-verify"
    NOTIFICATIONS_DATABASE_URL = "postgres://app:${local.db_pass}@${local.db_host}:5432/notifications?sslmode=no-verify"
    CATALOG_DATABASE_READ_URL  = var.db_read_replica ? "postgres://app:${local.db_pass}@${local.replica_url_part}:5432/catalog?sslmode=no-verify" : ""
  })
}
