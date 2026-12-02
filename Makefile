# Common tasks. Run `make help`.
SHELL := /bin/bash
K6 := docker compose --profile loadtest run --rm k6 run
CHART := infra/helm/scale-training
CRD_SCHEMAS := https://raw.githubusercontent.com/datreeio/CRDs-catalog/main/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json

.PHONY: help install build test up down restart logs ps seed e2e images \
        load-smoke load-browse load-flash load-stress scale-orders \
        chaos-kill-catalog chaos-stop-redis chaos-start-redis \
        helm-lint k8s-validate kind-up kind-down tf-validate psql-orders

help: ## Show this help
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-20s\033[0m %s\n", $$1, $$2}'

install: ## npm install
	npm ci

build: ## Compile TypeScript
	npm run build

test: ## Unit tests
	npm test

up: ## Start the whole stack (build images first)
	docker compose up -d --build --wait

down: ## Stop containers and delete their volumes (local data is lost)
	docker compose down -v

restart: ## Recreate app containers with the current env (.env)
	docker compose up -d --wait

logs: ## Follow app logs
	docker compose logs -f gateway catalog orders payments notifications

ps: ## Show containers
	docker compose ps

seed: ## Create sample events
	node scripts/seed.mjs

e2e: ## End-to-end tests against the running stack
	npm run test:e2e

images: ## Build all images (TAG, REGISTRY, PUSH=1, EXTRA_CA_CERT supported)
	./scripts/build-images.sh

load-smoke: ## k6 smoke test (30s)
	$(K6) /scripts/smoke.js

load-browse: ## k6 read-heavy test (RATE=300)
	$(K6) -e RATE=$${RATE:-300} /scripts/browse.js

load-flash: ## k6 flash sale (TICKETS=500 BUYERS=6000 VUS=300)
	$(K6) -e TICKETS=$${TICKETS:-500} -e BUYERS=$${BUYERS:-6000} -e VUS=$${VUS:-300} /scripts/flash-sale.js

load-stress: ## k6 ramp until it breaks (MAX_RATE=2000)
	$(K6) -e MAX_RATE=$${MAX_RATE:-2000} /scripts/stress.js

scale-orders: ## Run N replicas of orders (N=3)
	docker compose up -d --no-build --scale orders=$${N:-3}

chaos-kill-catalog: ## Kill catalog for 20s (watch the circuit breaker in orders)
	docker compose kill catalog && sleep 20 && docker compose start catalog

chaos-stop-redis: ## Stop Redis (cache, rate limiter and gate must fail open)
	docker compose stop redis

chaos-start-redis: ## Start Redis again
	docker compose start redis

psql-orders: ## psql into the orders database
	docker compose exec postgres psql -U app -d orders

helm-lint: ## Lint the Helm chart for both environments
	helm lint $(CHART) -f $(CHART)/values-local.yaml
	helm lint $(CHART) -f $(CHART)/values-aws.yaml

k8s-validate: ## Validate rendered manifests with kubeconform
	helm template st $(CHART) -f $(CHART)/values-local.yaml | kubeconform -strict -summary -schema-location default -schema-location '$(CRD_SCHEMAS)'
	helm template st $(CHART) -f $(CHART)/values-aws.yaml | kubeconform -strict -summary -schema-location default -schema-location '$(CRD_SCHEMAS)'
	kubeconform -strict -summary infra/k8s/local-deps.yaml

kind-up: ## Local Kubernetes (kind) deploy
	./scripts/kind-up.sh

kind-down: ## Delete the kind cluster
	kind delete cluster --name scale-training

tf-validate: ## terraform fmt + validate (no AWS account needed)
	cd infra/terraform/aws && terraform fmt -check -recursive && terraform init -backend=false -input=false >/dev/null && terraform validate
