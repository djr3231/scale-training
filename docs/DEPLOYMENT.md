# Deployment

Three levels. Each one builds on the one before.

| Level | Where | What it gives you | Cost |
|---|---|---|---|
| 1 | Docker Compose | Whole system + observability on your laptop | free |
| 2 | Kubernetes (kind) | Real Deployments, HPA, PDB, probes, rolling updates, NetworkPolicy | free |
| 3 | AWS (EKS + managed data stores) | Real cloud: multi-AZ, managed Postgres/Redis/Kafka, load balancer, IAM | **paid**, see below |

---

## Level 1: Docker Compose

```bash
npm ci
make up && make seed && make e2e
```

Behind a corporate TLS-inspecting proxy, `npm ci` inside the image build may fail on certificates.
Build with your CA as a build secret: `EXTRA_CA_CERT=/path/to/ca.pem make images`, then
`docker compose up -d --no-build`.

## Level 2: Kubernetes with kind

Requirements: `kind`, `kubectl`, `helm`.

```bash
make kind-up                  # cluster (1 control plane + 2 workers in 2 "zones"),
                              # metrics-server, images, Postgres/Redis/Redpanda, Helm release
kubectl -n scale-training get pods,hpa,pdb
kubectl -n scale-training port-forward svc/gateway 8080:3000 &
BASE_URL=http://localhost:8080 npm run test:e2e
```

Useful things to try:

```bash
# Rolling update with zero downtime: run k6 smoke in one terminal, then:
kubectl -n scale-training rollout restart deploy/orders
# Watch the HPA react under load:
kubectl -n scale-training get hpa -w
# Kill a pod: the Deployment replaces it, the PDB protects voluntary evictions
kubectl -n scale-training delete pod -l app.kubernetes.io/name=catalog --wait=false
# Drain a node: PDB keeps minAvailable=1
kubectl drain scale-training-worker --ignore-daemonsets --delete-emptydir-data
```

What the chart contains (`infra/helm/scale-training`):

- Deployment + Service per service, from one template (`values.yaml` → `services:`)
- Startup / liveness / readiness probes (liveness never checks dependencies)
- Rolling updates with `maxUnavailable: 0`, `terminationGracePeriodSeconds` > app drain delay
- HPA (CPU, fast scale-up, slow scale-down) or **KEDA** on Kafka lag for consumers
- PodDisruptionBudgets, topology spread across zones and nodes
- NetworkPolicies: internal services reachable only from this app
- Pod security: non-root, read-only root filesystem, no capabilities, seccomp
- Helm hooks: Kafka topic creation, database creation (AWS), ExternalSecret
- Config in a ConfigMap (pods roll on change through a checksum annotation), secrets in a Secret

Validate without a cluster: `make helm-lint k8s-validate`.

## Level 3: AWS

### What gets created (`infra/terraform/aws`)

```
VPC 3 AZs: public subnets (ALB, NAT) | private subnets (EKS nodes) | database subnets
EKS (managed node group, 2-10 nodes) + IAM roles for add-ons (Pod Identity)
RDS PostgreSQL 16 (optional Multi-AZ, optional read replica, pg_stat_statements, Performance Insights)
ElastiCache Redis 7 (primary + replica, automatic failover, TLS)
MSK Kafka 3 brokers (one per AZ, TLS)
ECR repositories (immutable tags, scan on push), Secrets Manager secret with DB URLs + JWT secret
```

### Rough cost

With the default dev settings in `terraform.tfvars.example`, all of this costs on the order of
**$0.80–1.00 per hour (~$600/month) if you leave it running**. The biggest parts: 3 × m6i.large nodes,
3 MSK brokers, NAT gateway, EKS control plane. Prices change and depend on the region: check the
AWS Pricing Calculator. **Run `terraform destroy` when you finish a practice session.**

### Steps

Requirements: an AWS account with admin rights for the first setup, `aws` CLI logged in, `terraform`,
`kubectl`, `helm`, Docker.

```bash
# 1. Infrastructure (~25 min, MSK is the slow part)
cd infra/terraform/aws
cp terraform.tfvars.example terraform.tfvars      # edit region etc.
terraform init
terraform apply
$(terraform output -raw kubeconfig_command)        # configures kubectl

# 2. Cluster add-ons (service account names must match addons-iam.tf)
helm repo add eks https://aws.github.io/eks-charts
helm repo add external-secrets https://charts.external-secrets.io
helm repo add kedacore https://kedacore.github.io/charts
helm repo add metrics-server https://kubernetes-sigs.github.io/metrics-server/
helm repo add autoscaler https://kubernetes.github.io/autoscaler
helm repo update

helm upgrade --install aws-load-balancer-controller eks/aws-load-balancer-controller -n kube-system \
  --set clusterName=$(terraform output -raw cluster_name) \
  --set region=$(terraform output -raw region) \
  --set vpcId=$(terraform output -raw vpc_id) \
  --set serviceAccount.name=aws-load-balancer-controller
helm upgrade --install external-secrets external-secrets/external-secrets -n external-secrets --create-namespace
helm upgrade --install keda kedacore/keda -n keda --create-namespace
helm upgrade --install metrics-server metrics-server/metrics-server -n kube-system
helm upgrade --install cluster-autoscaler autoscaler/cluster-autoscaler -n kube-system \
  --set autoDiscovery.clusterName=$(terraform output -raw cluster_name) \
  --set awsRegion=$(terraform output -raw region)

# edit the region in this file first
kubectl apply -f ../../k8s/aws/cluster-secret-store.yaml

# 3. Images -> ECR
REGISTRY=$(terraform output -raw ecr_registry)
aws ecr get-login-password --region $(terraform output -raw region) \
  | docker login --username AWS --password-stdin ${REGISTRY%%/*}
cd ../../..
TAG=$(git rev-parse --short HEAD) REGISTRY=$REGISTRY PUSH=1 ./scripts/build-images.sh
# (EKS nodes are x86_64 by default. On an ARM Mac add --platform linux/amd64 to the build.)

# 4. Fill infra/helm/scale-training/values-aws.yaml (all <...> placeholders) from:
cd infra/terraform/aws && terraform output && cd -
#    For HTTPS on the ALB you need an ACM certificate (and a domain). Without one,
#    change listen-ports to '[{"HTTP":80}]' and remove certificate-arn for a first test.

# 5. Deploy
kubectl create namespace scale-training
helm upgrade --install scale-training infra/helm/scale-training -n scale-training \
  -f infra/helm/scale-training/values-aws.yaml --set image.tag=$(git rev-parse --short HEAD) --wait

# 6. Verify
kubectl -n scale-training get pods,hpa,scaledobjects,ingress
ALB=$(kubectl -n scale-training get ingress gateway -o jsonpath='{.status.loadBalancer.ingress[0].hostname}')
# values-aws.yaml disables dev login. For a test run, set AUTH_DEV_LOGIN=true temporarily, then:
BASE_URL=http://$ALB npm run test:e2e
BASE_URL=http://$ALB k6 run load-tests/flash-sale.js     # run k6 from outside the cluster

# 7. Clean up (stops the cost)
helm -n scale-training uninstall scale-training
cd infra/terraform/aws && terraform destroy
```

### Production hardening checklist (not done here, on purpose)

- Remote Terraform state (S3 backend block in `versions.tf`) and separate state per environment
- `single_nat_gateway=false`, `db_multi_az=true`, bigger instance types, `deletion_protection`
- Private EKS endpoint, VPN/bastion
- Kafka auth (IAM or SASL/SCRAM) instead of network-only access
- Real identity provider, `AUTH_DEV_LOGIN=false` (already set in `values-aws.yaml`)
- RDS Proxy or PgBouncer before raising replica counts
- OpenTelemetry Collector + a tracing backend; Prometheus (or AMP) + Grafana (or AMG); alerts on SLOs
- GitOps (Argo CD / Flux) instead of `helm upgrade` from a laptop; CI pushes to ECR with OIDC, not static keys
- Backups tested by restoring them
