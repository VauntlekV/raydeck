.PHONY: all controller agent ops ui certs demo dev dev-reset frontend-dev frontend-dev-reset sub-dev check dist
all: controller agent ops
ops:
	CGO_ENABLED=0 go build -o bin/raydeck-ops ./cmd/raydeck-ops
ui:
	cd frontend && npm ci --no-audit --no-fund && npm run build
controller: ui
	CGO_ENABLED=0 go build -o bin/raydeck-controller ./cmd/controller
agent:
	bin=$$(sh deploy/build-agent.sh "$$(uname -m)") && install -D -m755 "$$bin" bin/raydeck-agent
certs:
	sh tests/certs.sh
demo: all certs
	sh tests/demo.sh
dev:
	node frontend/dev-demo.mjs
dev-reset:
	node frontend/dev-demo.mjs --reset
frontend-dev: dev
frontend-dev-reset: dev-reset
sub-dev:
	node frontend/dev-sub.mjs
check: export PATH := $(PATH):$(HOME)/.cargo/bin
check: all
	go test ./...
	go vet ./...
	cd agent && cargo fmt --check
	cd agent && cargo clippy --locked --all-targets -- -D warnings
	cd agent && cargo test --locked

.PHONY: check-ui
check-ui: ui
	RAYDECK_BROWSER_TEST=1 go test -count=1 -run '^TestBrowserM2$$' ./cmd/controller

dist:
	sh deploy/build-distribution.sh
