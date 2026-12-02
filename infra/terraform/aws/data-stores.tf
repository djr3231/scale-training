# ---------------------------------------------------------------- security groups
# Data stores accept traffic ONLY from EKS nodes (pods run on the nodes' network via VPC CNI).

resource "aws_security_group" "postgres" {
  name_prefix = "${var.name}-postgres-"
  vpc_id      = module.vpc.vpc_id
  ingress {
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [module.eks.node_security_group_id]
  }
}

resource "aws_security_group" "redis" {
  name_prefix = "${var.name}-redis-"
  vpc_id      = module.vpc.vpc_id
  ingress {
    from_port       = 6379
    to_port         = 6379
    protocol        = "tcp"
    security_groups = [module.eks.node_security_group_id]
  }
}

resource "aws_security_group" "kafka" {
  name_prefix = "${var.name}-kafka-"
  vpc_id      = module.vpc.vpc_id
  ingress {
    from_port       = 9094
    to_port         = 9094
    protocol        = "tcp"
    security_groups = [module.eks.node_security_group_id]
  }
}

# ---------------------------------------------------------------- Postgres (RDS)

resource "random_password" "db" {
  length  = 32
  special = false
}

resource "aws_db_parameter_group" "postgres" {
  name_prefix = "${var.name}-pg16-"
  family      = "postgres16"

  parameter {
    name         = "shared_preload_libraries"
    value        = "pg_stat_statements"
    apply_method = "pending-reboot"
  }
  parameter {
    name  = "log_min_duration_statement"
    value = "250"
  }
}

# One instance hosts the 4 service databases (database-per-service, shared instance).
# Next step at scale: one instance (or Aurora cluster) per service so they scale and fail independently.
resource "aws_db_instance" "main" {
  identifier_prefix = "${var.name}-${var.environment}-"
  engine            = "postgres"
  engine_version    = "16"
  instance_class    = var.db_instance_class

  allocated_storage     = 50
  max_allocated_storage = 500 # storage autoscaling
  storage_type          = "gp3"
  storage_encrypted     = true

  db_name  = "app"
  username = "app"
  password = random_password.db.result

  multi_az               = var.db_multi_az
  db_subnet_group_name   = module.vpc.database_subnet_group_name
  vpc_security_group_ids = [aws_security_group.postgres.id]
  parameter_group_name   = aws_db_parameter_group.postgres.name

  backup_retention_period      = 7
  performance_insights_enabled = true
  deletion_protection          = var.environment == "prod"
  skip_final_snapshot          = var.environment != "prod"
  final_snapshot_identifier    = var.environment == "prod" ? "${var.name}-final" : null
  apply_immediately            = var.environment != "prod"
}

resource "aws_db_instance" "replica" {
  count               = var.db_read_replica ? 1 : 0
  identifier_prefix   = "${var.name}-${var.environment}-replica-"
  replicate_source_db = aws_db_instance.main.identifier
  instance_class      = var.db_instance_class
  storage_encrypted   = true

  vpc_security_group_ids       = [aws_security_group.postgres.id]
  parameter_group_name         = aws_db_parameter_group.postgres.name
  performance_insights_enabled = true
  skip_final_snapshot          = true
}

# ---------------------------------------------------------------- Redis (ElastiCache)

resource "aws_elasticache_subnet_group" "redis" {
  name       = "${var.name}-${var.environment}"
  subnet_ids = module.vpc.database_subnets
}

# Primary + 1 replica in another AZ with automatic failover.
# For more write throughput: cluster mode (sharding). Our Lua keys already use {hash tags}.
resource "aws_elasticache_replication_group" "redis" {
  replication_group_id = "${var.name}-${var.environment}"
  description          = "Cache, rate limiter and inventory gate"
  engine               = "redis"
  engine_version       = "7.1"
  node_type            = var.redis_node_type
  num_cache_clusters   = 2
  port                 = 6379

  automatic_failover_enabled = true
  multi_az_enabled           = true
  transit_encryption_enabled = true
  at_rest_encryption_enabled = true

  subnet_group_name  = aws_elasticache_subnet_group.redis.name
  security_group_ids = [aws_security_group.redis.id]

  parameter_group_name = "default.redis7"
}

# ---------------------------------------------------------------- Kafka (MSK)

resource "aws_msk_cluster" "kafka" {
  cluster_name           = "${var.name}-${var.environment}"
  kafka_version          = var.kafka_version
  number_of_broker_nodes = 3 # one per AZ, topics use replication factor 3

  broker_node_group_info {
    instance_type   = var.kafka_instance_type
    client_subnets  = module.vpc.database_subnets
    security_groups = [aws_security_group.kafka.id]
    storage_info {
      ebs_storage_info { volume_size = 100 }
    }
  }

  encryption_info {
    encryption_in_transit {
      client_broker = "TLS"
      in_cluster    = true
    }
  }

  # TLS without client auth; access is limited by the security group.
  # Hardening step: IAM or SASL/SCRAM auth (see docs/DEPLOYMENT.md).
  client_authentication {
    unauthenticated = true
  }
}
