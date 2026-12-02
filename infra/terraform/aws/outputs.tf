output "region" {
  value = var.region
}

output "cluster_name" {
  value = module.eks.cluster_name
}

output "kubeconfig_command" {
  value = "aws eks update-kubeconfig --region ${var.region} --name ${module.eks.cluster_name}"
}

output "ecr_registry" {
  description = "Use as REGISTRY for scripts/build-images.sh and image.registry in values-aws.yaml"
  value       = "${split("/", aws_ecr_repository.service["gateway"].repository_url)[0]}/${var.name}"
}

output "rds_endpoint" {
  value = aws_db_instance.main.address
}

output "redis_url" {
  value = "rediss://${aws_elasticache_replication_group.redis.primary_endpoint_address}:6379"
}

output "kafka_bootstrap_brokers_tls" {
  value = aws_msk_cluster.kafka.bootstrap_brokers_tls
}

output "app_secret_arn" {
  value = aws_secretsmanager_secret.app.arn
}

output "vpc_id" {
  description = "Needed by the AWS Load Balancer Controller Helm install"
  value       = module.vpc.vpc_id
}
