terraform {
  required_version = ">= 1.6"

  required_providers {
    aws    = { source = "hashicorp/aws", version = "~> 6.60" }
    random = { source = "hashicorp/random", version = "~> 3.6" }
  }

  # Remote state: required for teams (shared + locked). Create the bucket once, then uncomment.
  # backend "s3" {
  #   bucket       = "my-terraform-state-bucket"
  #   key          = "scale-training/terraform.tfstate"
  #   region       = "eu-west-1"
  #   encrypt      = true
  #   use_lockfile = true
  # }
}

provider "aws" {
  region = var.region
  default_tags {
    tags = {
      Project     = var.name
      Environment = var.environment
      ManagedBy   = "terraform"
    }
  }
}
